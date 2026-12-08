// The worker only inherits native transport settings, not arbitrary code or Node debugging flags.
import { isAbsolute } from "node:path";

const TLS_SWITCH = /^--(?:no-)?(?:use-(?:bundled|openssl|system)-ca|tls-(?:min|max)-v1\.[0-3])$/;
export const POLICY_ERROR = "无法继承 Pi 的代理或 TLS 策略，未发送通知";

function nodeOptions(value: string): string[] {
  // NODE_OPTIONS splits on spaces outside double quotes; backslashes escape only within quotes.
  const args: string[] = [];
  let arg = "";
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char === '"') quoted = !quoted;
    else if (char === "\\" && quoted && i + 1 < value.length) arg += value[++i];
    else if (char === " " && !quoted) {
      if (arg) args.push(arg);
      arg = "";
    } else arg += char;
  }
  if (quoted) throw new Error(POLICY_ERROR);
  if (arg) args.push(arg);
  return args;
}

export interface WebhookProxy {
  httpProxy: string;
  httpsProxy: string;
  noProxy: string;
}

function symbolValue(object: unknown, description: string): unknown {
  if (!object || typeof object !== "object") return undefined;
  const key = Object.getOwnPropertySymbols(object).find(symbol => symbol.description === description);
  return key === undefined ? undefined : (object as Record<symbol, unknown>)[key];
}

function installedProxyAddresses(): Pick<WebhookProxy, "httpProxy" | "httpsProxy"> | undefined {
  const globals = globalThis as typeof globalThis & Record<symbol, unknown>;
  const dispatcher = globals[Symbol.for("undici.globalDispatcher.2")] ?? globals[Symbol.for("undici.globalDispatcher.1")];
  if (dispatcher === undefined) return undefined;
  const direct = symbolValue(dispatcher, "no proxy agent");
  if (!direct) {
    if (typeof dispatcher === "object" && dispatcher?.constructor?.name === "Agent") return undefined;
    throw new Error(POLICY_ERROR);
  }
  // Pi 1.8.0's Undici 8.12.4 dispatcher captures proxy addresses at construction.
  // Its bundled CLI owns a separate copy, so match the private symbol descriptions,
  // not symbol or class identity. Fail closed if the proxy layout is unrecognized.
  function address(description: string): string {
    const agent = symbolValue(dispatcher, description);
    if (agent === direct) return "";
    const options = symbolValue(agent, "proxy agent options") as { uri?: unknown } | undefined;
    if (typeof options?.uri !== "string" || !options.uri) throw new Error(POLICY_ERROR);
    return options.uri;
  }
  return { httpProxy: address("http proxy agent"), httpsProxy: address("https proxy agent") };
}

export function deliveryPolicy(type: "webhook" | "email", env: NodeJS.ProcessEnv, argv: string[]): { execArgv: string[]; proxy?: WebhookProxy } {
  // A relative CA file can resolve differently after Pi changes projects.
  if (env.NODE_EXTRA_CA_CERTS && !isAbsolute(env.NODE_EXTRA_CA_CERTS)) throw new Error(POLICY_ERROR);
  const flags = [...nodeOptions(env.NODE_OPTIONS ?? ""), ...argv];
  const inherited: string[] = [];
  let envProxy: boolean | undefined;
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i].replace(/^--[^=]+/, name => name.replaceAll("_", "-"));
    const name = flag.split("=", 1)[0];
    if (name === "--use-env-proxy" || name === "--no-use-env-proxy") {
      // The worker applies the policy in Undici; Pi's minimum Node 22.19.0 lacks this flag.
      envProxy = name === "--use-env-proxy";
    } else if (TLS_SWITCH.test(flag)) {
      inherited.push(flag);
    } else if (name === "--tls-cipher-list") {
      const value = flag === name ? flags[++i] : flag.slice(name.length + 1);
      if (value === undefined) throw new Error(POLICY_ERROR);
      inherited.push(`${name}=${value}`);
    } else if (type === "webhook" && (/^-(?:r|e|p)/.test(name) || /^--(?:require|import|(?:experimental-)?loader|eval|print|(?:experimental-)?snapshot-blob)$/.test(name))) {
      // A preload or custom host entry can install an in-memory dispatcher. Do not run it in the
      // worker or silently assume a direct connection is equivalent.
      throw new Error(POLICY_ERROR);
    } else if (/^--(?:tls-|openssl-|(?:enable|force)-fips|(?:experimental-)?(?:default-)?config-file|(?:experimental-)?permission)/.test(name)) {
      throw new Error(POLICY_ERROR);
    }
  }
  if (type === "email") return { execArgv: inherited }; // QQ SMTP has always used its own direct TLS transport.

  if (env.all_proxy || env.ALL_PROXY) throw new Error(POLICY_ERROR);
  const installed = installedProxyAddresses();
  const { httpProxy, httpsProxy } = installed ?? {
    httpProxy: env.http_proxy ?? env.HTTP_PROXY ?? "",
    httpsProxy: env.https_proxy ?? env.HTTPS_PROXY ?? "",
  };
  if (!httpProxy && !httpsProxy) return { execArgv: inherited };
  if (!installed && envProxy === false) throw new Error(POLICY_ERROR);
  for (const proxy of [httpProxy, httpsProxy]) {
    if (proxy && (!URL.canParse(proxy) || !["http:", "https:"].includes(new URL(proxy).protocol))) throw new Error(POLICY_ERROR);
  }
  // Unlike the proxy addresses, Pi's env-sourced bypass rules are live. Sample at dispatch.
  return { execArgv: inherited, proxy: { httpProxy, httpsProxy, noProxy: env.no_proxy ?? env.NO_PROXY ?? "" } };
}

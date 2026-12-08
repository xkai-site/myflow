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

export function deliveryExecArgv(type: "webhook" | "email", env: NodeJS.ProcessEnv, argv: string[]): string[] {
  // A relative CA file can resolve differently after Pi changes projects.
  if (env.NODE_EXTRA_CA_CERTS && !isAbsolute(env.NODE_EXTRA_CA_CERTS)) throw new Error(POLICY_ERROR);
  const flags = [...nodeOptions(env.NODE_OPTIONS ?? ""), ...argv];
  const inherited: string[] = [];
  let envProxy: boolean | undefined;
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i].replace(/^--[^=]+/, name => name.replaceAll("_", "-"));
    const name = flag.split("=", 1)[0];
    if (name === "--use-env-proxy" || name === "--no-use-env-proxy") {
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
  if (type === "email") return inherited; // QQ SMTP has always used its own direct TLS transport.

  const httpProxy = env.http_proxy ?? env.HTTP_PROXY;
  const httpsProxy = env.https_proxy ?? env.HTTPS_PROXY;
  if (env.all_proxy || env.ALL_PROXY) throw new Error(POLICY_ERROR);
  if (httpProxy || httpsProxy) {
    // Pi's built-in httpProxy setting also populates these variables even without a Node flag.
    if (envProxy === false || !process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) throw new Error(POLICY_ERROR);
    for (const proxy of [httpProxy, httpsProxy]) {
      if (proxy && (!URL.canParse(proxy) || !["http:", "https:"].includes(new URL(proxy).protocol))) throw new Error(POLICY_ERROR);
    }
    const noProxy = env.no_proxy ?? env.NO_PROXY ?? "";
    // Node and Pi's Undici do not agree on all bypass patterns (e.g. *.example.com at the apex).
    if (noProxy !== "*" && noProxy.split(/[,\s]+/).some(entry => entry && !/^\.?[a-z0-9.-]+(?::[1-9]\d*)?$/i.test(entry))) {
      throw new Error(POLICY_ERROR);
    }
    inherited.push("--use-env-proxy");
  }
  return inherited;
}

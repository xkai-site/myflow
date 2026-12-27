import { emailOptionProblems, validateEmailOptions } from "../mail/options.ts";
import type { Logger, Notifier, NotifierRegistry, ProviderConfig } from "../types.ts";
import { createDebugNotifier } from "./debug.ts";
import { validateHttpOptions } from "./http.ts";
import { createTerminalNotifier } from "./terminal.ts";

interface ChannelHost {
  log: Logger;
  external(id: string, type: "email" | "webhook", options: Record<string, unknown>): Notifier;
  reliable(notifier: Notifier): Notifier;
}
interface ChannelDefinition {
  create(host: ChannelHost, id: string, options: Record<string, unknown>): Notifier;
  declarationProblems?(options: Record<string, unknown>): { field?: string; message: string }[];
  validate?(options: Record<string, unknown>): string | undefined;
  details?: boolean;
}

// 声明允许暂缺地址；启用和发送需要完整参数。终端和凭据的可用性由宿主实时提供。
const channels = new Map<string, ChannelDefinition>([
  ["terminal", { create: ({ log }, id) => createTerminalNotifier(id, { log }) }],
  ["debug", { create: ({ log }, id) => createDebugNotifier(id, { log }) }],
  ["webhook", {
    create: (host, id, options) => host.external(id, "webhook", options),
    validate: validateHttpOptions,
  }],
  ["email", {
    create: (host, id, options) => host.external(id, "email", options),
    declarationProblems: emailOptionProblems,
    validate: validateEmailOptions,
    details: true,
  }],
]);

export function registerChannels(registry: NotifierRegistry, host: ChannelHost): void {
  for (const [type, definition] of channels) {
    registry.register(type, (id, options) => host.reliable(definition.create(host, id, options as Record<string, unknown>)));
  }
}

export function supportsDetails(type: string): boolean {
  return channels.get(type)?.details === true;
}

export function declarationProblems(type: string, options: Record<string, unknown>) {
  return channels.get(type)?.declarationProblems?.(options) ?? [];
}

export function channelProblem({ type, options }: ProviderConfig): string | undefined {
  const definition = channels.get(type);
  return definition ? definition.validate?.(options) : "未注册的接收方式类型";
}

/** Native boundary only. No platform policy leaks into authorization, settings or SMTP. */
import { createRequire } from "node:module";
import { CredentialStoreError, type CredentialStore } from "../mail/credentials.ts";

// Preserve the existing Windows entry identity; no migration or credential copy is needed.
export const QQ_VAULT_SERVICE = "pi-notification.qq-smtp";
export const QQ_VAULT_ACCOUNT = "authorization-code";
interface NativeEntry {
  getPassword(): string | null;
  setPassword(value: string): void;
  deletePassword(): unknown;
}
interface KeyringBinding {
  Entry: new (service: string, account: string, options: { linux: { store: "secret-service" } }) => NativeEntry;
}

function nativeFailure(error: unknown, stage?: "connect"): CredentialStoreError {
  // The binding typically exposes GenericFailure with the Rust error text, not the original D-Bus code.
  // Match only known backend signals; neither a generic storage error nor a prompt failure proves a lock.
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const detail = error instanceof Error ? error.message.split("\n", 1)[0]
    .replace(/^(?:Platform failure: |Couldn't access platform storage: )/, "") : "";
  if (code === "org.freedesktop.Secret.Error.IsLocked" || detail === "Secret Service: object locked") {
    return new CredentialStoreError("locked", stage);
  }
  if (code === "org.freedesktop.DBus.Error.AccessDenied") return new CredentialStoreError("access_denied", stage);
  if (code === "org.freedesktop.DBus.Error.ServiceUnknown" || code === "org.freedesktop.DBus.Error.Disconnected"
    || detail === "No DBus session or Secret Service provider found"
    || detail === "DBus error: The name org.freedesktop.secrets was not provided by any .service files"
    || /^DBus error: Failed to connect to socket .+: (?:No such file or directory|Connection refused)$/.test(detail)
    || detail === "DBus error: Unable to autolaunch a dbus-daemon without a $DISPLAY for X11"
    || detail === "DBus error: Using X11 for dbus-daemon autolaunch was disabled at compile time, set your DBUS_SESSION_BUS_ADDRESS instead") {
    return new CredentialStoreError("service_unavailable", stage);
  }
  return new CredentialStoreError("unknown", stage);
}

/** Lazy construction; on Linux require persistent Secret Service, not volatile keyutils. */
export function systemCredentialStore(load: () => KeyringBinding = () => createRequire(import.meta.url)("@napi-rs/keyring"), identity?: string): CredentialStore {
  let entry: NativeEntry | undefined;
  function connect(): NativeEntry {
    if (entry) return entry;
    let Entry: KeyringBinding["Entry"];
    try {
      Entry = load().Entry;
      if (typeof Entry !== "function") throw new Error("Missing keyring Entry export");
    } catch { throw new CredentialStoreError("native_load_failed", "load"); }
    try {
      entry = new Entry(identity ? "pi-notification.smtp" : QQ_VAULT_SERVICE, identity ?? QQ_VAULT_ACCOUNT, { linux: { store: "secret-service" } });
      return entry;
    } catch (error) { throw nativeFailure(error, "connect"); }
  }
  function operate<T>(operation: (entry: NativeEntry) => T): T {
    const connected = connect();
    try { return operation(connected); }
    catch (error) {
      const failure = nativeFailure(error);
      if (failure.code === "service_unavailable") entry = undefined;
      throw failure;
    }
  }
  return {
    check() { connect(); },
    get: () => operate((entry) => entry.getPassword()) || undefined,
    set: (value) => operate((entry) => entry.setPassword(value)),
    delete: () => { operate((entry) => entry.deletePassword()); },
  };
}

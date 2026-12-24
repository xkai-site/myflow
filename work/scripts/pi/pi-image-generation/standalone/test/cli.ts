import { oauth } from "./oauth-fixture.ts";

globalThis.fetch = oauth;
await import("../cli.ts");

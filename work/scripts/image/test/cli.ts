import { oauth } from "./oauth-fixture.ts";

globalThis.fetch = oauth;
await import("../src/cli.ts");

import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },

      // The `AI` binding is a remote binding: Workers AI has no local
      // implementation, so the pool would otherwise open a remote proxy session
      // and demand a CLOUDFLARE_API_TOKEN just to start.
      //
      // The suite must run on a fresh clone with no Cloudflare account, so the
      // proxy stays off. `env.AI` is therefore present but non-functional under
      // test, which is exactly why inference sits behind the TriageModel seam
      // and every test passes a scripted model instead.
      remoteBindings: false
    })
  ]
});

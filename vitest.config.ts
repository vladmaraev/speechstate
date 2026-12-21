import { defineConfig, mergeConfig } from "vitest/config";
import type {} from "@vitest/browser/providers/webdriverio";
import viteConfig from "./vite.config";

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      browser: {
        enabled: true,
        provider: "webdriverio",
        instances: [
          {
            browser: "firefox",
            capabilities: {
              "moz:firefoxOptions": {
                prefs: {
                  "media.navigator.permission.disabled": true,
                  "media.navigator.streams.fake": true,
                },
              },
            },
          },
        ],
        api: { host: "0.0.0.0" },
      },
    },
  }),
);

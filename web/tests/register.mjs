// Lets `node --test` run the TypeScript under lib/ without a build step
// or a test framework: Node strips types itself (22.18+/23.6+), and this
// hook adds what the app's bundler normally supplies — extensionless
// relative imports and the `@/` alias. Local only; see docs/services/web.md.
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

registerHooks({
  resolve(specifier, context, next) {
    let target = specifier;
    if (specifier.startsWith("@/")) target = pathToFileURL(path.join(root, specifier.slice(2))).href;
    else if (specifier.startsWith(".") && context.parentURL) target = new URL(specifier, context.parentURL).href;
    if (target.startsWith("file:") && !path.extname(fileURLToPath(target))) {
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        const candidate = fileURLToPath(target) + ext;
        if (existsSync(candidate)) return next(pathToFileURL(candidate).href, context);
      }
    }
    return next(target === specifier ? specifier : target, context);
  },
});

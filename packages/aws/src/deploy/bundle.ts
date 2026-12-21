import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { type BuildFailure, build, type Plugin } from "esbuild"
import { zipSync } from "fflate"
import { PortaskError } from "portask"
import { hash, type Target } from "../naming.ts"

export interface TaskSource {
  /** Absolute path of the file that exports the task or function. */
  file: string
  exportName: string
}

export interface Bundle {
  zip: Uint8Array
  hash: string
}

/** Lambda's limit for code sent directly in a request. */
const MAX_ZIP_BYTES = 50_000_000

const RUNTIMES = {
  task: { path: "@portask/aws/runtime", create: "createHandler" },
  // Apart, so that plain functions don't carry the SDK for durable ones.
  function: { path: "@portask/aws/runtime/functions", create: "createFunctionHandler" },
}

/** A source map that says nothing about the file it is added to. */
const NO_MAP = `\n//# sourceMappingURL=data:application/json;base64,${btoa('{"version":3,"sources":[""],"mappings":"AAAA"}')}`

/**
 * Node reads the whole source map for the first stack trace. With the AWS SDK in it, that takes a small
 * Lambda function most of a second, so only the project's own code is in the map.
 */
const ownCodeOnly: Plugin = {
  name: "portask-source-map",
  setup({ onLoad }) {
    onLoad({ filter: /[\\/]node_modules[\\/].*\.[cm]?js$/ }, async ({ path }) => ({
      contents: (await readFile(path, "utf8")) + NO_MAP,
      loader: "js",
    }))
  },
}

/** Builds one task or function, with everything it imports, into a zip that Lambda can run. */
export async function bundle(
  { file, exportName }: TaskSource,
  kind: keyof typeof RUNTIMES,
  options: Target & { deadLetter?: boolean },
  root: string,
): Promise<Bundle> {
  const runtime = RUNTIMES[kind]
  const { outputFiles } = await build({
    stdin: {
      contents: [
        `import { ${runtime.create} } from ${JSON.stringify(runtime.path)}`,
        `import { ${exportName} as definition } from ${JSON.stringify(file)}`,
        `export const handler = ${runtime.create}(definition, ${JSON.stringify(options)})`,
      ].join("\n"),
      resolveDir: root,
      sourcefile: "portask-entry.ts",
      loader: "ts",
    },
    absWorkingDir: root,
    // The project may not have installed @portask/aws itself, only the CLI that brought it.
    alias: { [runtime.path]: runtimePath(kind) },
    outfile: "index.mjs",
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    target: "node24",
    // Error names come from class names, so keep them.
    keepNames: true,
    legalComments: "none",
    sourcemap: "linked",
    sourcesContent: false,
    plugins: [ownCodeOnly],
    logLevel: "silent",
    // CommonJS packages use names that ES modules don't have. `var` allows code to define its own.
    banner: {
      js: [
        `import { createRequire as __createRequire } from "node:module";`,
        `const require = __createRequire(import.meta.url);`,
        `var __filename = import.meta.filename, __dirname = import.meta.dirname;`,
      ].join(" "),
    },
  }).catch((error) => {
    throw describeFailure(error, root)
  })
  // A fixed date makes equal code give an equal zip. fflate reads the date in local time.
  const mtime = new Date(1980, 0, 1)
  const files = Object.fromEntries(outputFiles.map((output) => [path.basename(output.path), output.contents]))
  const zip = zipSync(files, { mtime, level: 9 })
  if (zip.byteLength > MAX_ZIP_BYTES) {
    throw new PortaskError(
      `The bundle of ${path.relative(root, file)} is over Lambda's 50 MB limit. Remove large dependencies.`,
    )
  }
  return { zip, hash: hash(zip) }
}

/** This package's own runtime entry: the source while developing portask itself, otherwise the build. */
function runtimePath(kind: keyof typeof RUNTIMES): string {
  const file = kind === "task" ? "index" : "functions"
  const source = fileURLToPath(new URL(`../runtime/${file}.ts`, import.meta.url))
  return existsSync(source) ? source : fileURLToPath(import.meta.resolve(RUNTIMES[kind].path))
}

/** Turns esbuild's error into one line per problem. */
function describeFailure(error: unknown, root: string): unknown {
  const { errors } = error as Partial<BuildFailure>
  if (!errors) return error
  const lines = errors.map(({ text, location }) =>
    location ? `${path.relative(root, path.resolve(root, location.file))}:${location.line} ${text}` : text,
  )
  return new PortaskError(lines.join("\n"), { cause: error })
}

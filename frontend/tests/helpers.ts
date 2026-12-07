import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

export interface CompileRoutesOptions {
  prefix?: string
  includeLib?: boolean
  includeInstrumentation?: boolean
}

// Native Node runner plus the repository's existing compiler: compile route
// imports into an isolated module tree so actual handlers can run without Next.
// No test-only behavior is added to production handlers.
export function compileRoutes(options: CompileRoutesOptions = {}): string {
  const {
    prefix = '.route-tests-',
    includeLib = true,
    includeInstrumentation = false,
  } = options
  const output = fs.mkdtempSync(path.join(process.cwd(), 'node_modules', prefix))
  fs.writeFileSync(path.join(output, 'package.json'), '{"type":"module"}')
  function compile(source: string, dest: string) {
    fs.mkdirSync(dest, { recursive: true })
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        compile(path.join(source, entry.name), path.join(dest, entry.name))
        continue
      }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue
      const code = ts.transpileModule(fs.readFileSync(path.join(source, entry.name), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText
        .replace(/(from\s+['"]|import\(['"])(\.[^'"]+)(['"])/g, '$1$2.js$3')
        .replaceAll("'next/server'", "'next/server.js'")
      fs.writeFileSync(path.join(dest, entry.name.replace(/\.ts$/, '.js')), code)
    }
  }
  compile(path.join(process.cwd(), 'app', 'api'), path.join(output, 'api'))
  if (includeLib) {
    compile(path.join(process.cwd(), 'app', 'lib'), path.join(output, 'lib'))
  }
  if (includeInstrumentation) {
    const instrumentation = ts.transpileModule(
      fs.readFileSync(path.join(process.cwd(), 'instrumentation.ts'), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
    ).outputText
      .replaceAll('./app/api/payments', './api/payments.js')
      .replaceAll('./app/api/db', './api/db.js')
    fs.writeFileSync(path.join(output, 'instrumentation.js'), instrumentation)
  }
  return output
}

#!/usr/bin/env node
/**
 * Static safety checker for server/*.js:
 *   1. `node --check` syntax verification on every server/*.js file.
 *   2. TypeScript `checkJs` (without lib.dom.d.ts so browser globals like `status`
 *      don't mask Node ReferenceErrors) flagging undefined names / TDZ / missing local modules.
 *   3. Destructured local `require('./...')` export existence verification.
 *
 * Exits non-zero if any error is found. Run: `node scripts/check-server.cjs`
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const rootDir = path.resolve(__dirname, '..');
const serverDir = path.join(rootDir, 'server');
const tsPath = path.join(rootDir, 'canvas-app', 'node_modules', 'typescript');

let exitCode = 0;

// 1. node --check
const allJsFiles = fs.readdirSync(serverDir).filter((f) => f.endsWith('.js')).sort();
let syntaxFails = 0;
for (const file of allJsFiles) {
  const full = path.join(serverDir, file);
  try {
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  } catch (err) {
    syntaxFails++;
    exitCode = 1;
    console.error(`[SYNTAX] ${file}: ${err.stderr ? String(err.stderr).trim() : err.message}`);
  }
}

if (!fs.existsSync(tsPath)) {
  console.warn('[WARN] canvas-app/node_modules/typescript not found; skipping no-undef and export checks.');
  process.exit(exitCode);
}

const ts = require(tsPath);
const runtimeFiles = allJsFiles
  .filter((f) => !f.endsWith('.test.js'))
  .map((f) => path.join(serverDir, f));

// 2. Undefined-name / TDZ check (no lib.dom.d.ts!)
const options = {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  esModuleInterop: true,
  skipLibCheck: true,
  types: [],
  lib: ['lib.es2022.d.ts'],
};

const nodeGlobals = `
declare var require: NodeRequire;
interface NodeRequire { (id: string): any; resolve(id: string): string; cache: any; main: any; }
declare var module: { exports: any; id: string; filename: string; loaded: boolean; parent: any; children: any[]; };
declare var exports: any;
declare var __dirname: string;
declare var __filename: string;
declare var process: any;
declare var Buffer: any;
declare var console: any;
declare var setTimeout: any;
declare var clearTimeout: any;
declare var setInterval: any;
declare var clearInterval: any;
declare var setImmediate: any;
declare var clearImmediate: any;
declare var queueMicrotask: any;
declare var global: any;
declare var globalThis: any;
declare var fetch: any;
declare var Headers: any;
declare var Request: any;
declare var Response: any;
declare var FormData: any;
declare var Blob: any;
declare var File: any;
declare var URL: any;
declare var URLSearchParams: any;
declare var AbortController: any;
declare var AbortSignal: any;
declare var TextEncoder: any;
declare var TextDecoder: any;
declare var structuredClone: any;
declare var crypto: any;
declare var performance: any;
declare var Event: any;
declare var EventTarget: any;
declare var ReadableStream: any;
declare var WritableStream: any;
declare var TransformStream: any;
declare var WebSocket: any;
declare var Intl: any;
declare var atob: any;
declare var btoa: any;
declare var DOMException: any;
`;

const virtualName = path.join(serverDir, '__node_globals__.d.ts');
const host = ts.createCompilerHost(options);
const origGetSourceFile = host.getSourceFile.bind(host);
const origFileExists = host.fileExists.bind(host);
host.getSourceFile = (fileName, languageVersion) => {
  if (path.resolve(fileName) === path.resolve(virtualName)) {
    return ts.createSourceFile(fileName, nodeGlobals, languageVersion);
  }
  return origGetSourceFile(fileName, languageVersion);
};
host.fileExists = (fileName) => {
  if (path.resolve(fileName) === path.resolve(virtualName)) return true;
  return origFileExists(fileName);
};

const program = ts.createProgram([virtualName, ...runtimeFiles], options, host);
const diagnostics = ts.getPreEmitDiagnostics(program);
const undefCodes = new Set([2304, 2552, 2686, 2580, 2584, 2581, 2448, 2454]);
const undefHits = diagnostics.filter((d) => undefCodes.has(d.code));
const missingLocalMods = diagnostics.filter(
  (d) => d.code === 2307 && /Cannot find module '\./.test(ts.flattenDiagnosticMessageText(d.messageText, ' '))
);

for (const d of [...undefHits, ...missingLocalMods]) {
  exitCode = 1;
  const pos = d.file ? d.file.getLineAndCharacterOfPosition(d.start) : { line: -1, character: -1 };
  const name = d.file ? path.basename(d.file.fileName) : '(global)';
  const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
  console.error(`[TS${d.code}] ${name}:${pos.line + 1}:${pos.character + 1} - ${msg}`);
}

// 3. Destructured local require('./...') export verification
const exportMap = new Map();
for (const full of runtimeFiles) {
  const src = fs.readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(full, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const keys = new Set();
  let hasObjectExport = false;
  let hasDynamicExport = false;
  sf.forEachChild((node) => {
    if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)) {
      const { left, right } = node.expression;
      if (left.getText(sf) === 'module.exports') {
        if (ts.isObjectLiteralExpression(right)) {
          hasObjectExport = true;
          for (const p of right.properties) {
            if (ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) {
              keys.add(p.name.getText(sf));
            } else {
              hasDynamicExport = true;
            }
          }
        } else {
          hasDynamicExport = true;
        }
      }
    }
  });
  if (hasObjectExport && !hasDynamicExport) {
    exportMap.set(path.basename(full, '.js'), keys);
  }
}

let exportMisses = 0;
for (const full of runtimeFiles) {
  const src = fs.readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(full, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const file = path.basename(full);
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && ts.isCallExpression(node.initializer)) {
      const call = node.initializer;
      if (call.expression.getText(sf) === 'require' && call.arguments.length === 1 && ts.isStringLiteral(call.arguments[0])) {
        const req = call.arguments[0].text;
        if (req.startsWith('./') && !req.slice(2).includes('/')) {
          const mod = req.slice(2).replace(/\.js$/, '');
          const exp = exportMap.get(mod);
          if (exp) {
            for (const el of node.name.elements) {
              const propName = (el.propertyName || el.name).getText(sf);
              if (!exp.has(propName)) {
                exportMisses++;
                exitCode = 1;
                const pos = sf.getLineAndCharacterOfPosition(el.getStart(sf));
                console.error(`[EXPORT] ${file}:${pos.line + 1} destructures '${propName}' from '${req}' (missing from module.exports)`);
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

if (exitCode === 0) {
  console.log(`check-server OK: ${allJsFiles.length} syntax, ${runtimeFiles.length} no-undef/export checked (0 issues).`);
} else {
  console.error(`check-server FAILED: syntax=${syntaxFails} undef=${undefHits.length} missingLocalMod=${missingLocalMods.length} exportMisses=${exportMisses}`);
}
process.exit(exitCode);

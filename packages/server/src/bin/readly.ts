/** readly CLI — `readly serve [--port N]`. */
import { DEFAULT_PORT, startServe } from '../serve.js'
import { VERSION } from '../version.js'

const args = process.argv.slice(2)
const command = args[0] ?? 'serve'

if (command !== 'serve') {
  console.error(`usage: readly serve [--port N]  (unknown command: ${command})`)
  process.exit(2)
}

let port = DEFAULT_PORT
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--port') {
    const parsed = Number(args[++i])
    if (!Number.isInteger(parsed) || parsed <= 0) {
      console.error('readly: --port needs a positive integer')
      process.exit(2)
    }
    port = parsed
  }
}

const handle = await startServe({ port })
console.log(`readly ${VERSION} serving on http://127.0.0.1:${handle.port}`)

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void handle.close().finally(() => process.exit(0))
  })
}

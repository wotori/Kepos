import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const message =
  'Kepos · Выбор файла разрешает агенту этой ветки читать, изменять и проверять программу в изоляции до перезапуска сервера.'

// Keep the script fixed. The expected path is display text, never AppleScript
// or a command. A cancelled dialog cannot fall back to the suggested file.
const script = `
on run arguments
  activate
  try
    set selectedFile to choose file with prompt (item 1 of arguments) default location (path to home folder)
    return POSIX path of selectedFile
  on error number -128
    return ""
  end try
end run`

/** Ask the person at this computer to select one file. No shell or browser-supplied path. */
export async function chooseProgram(expected) {
  const options = { timeout: 120000, maxBuffer: 8192, encoding: 'utf8' }
  if (process.platform === 'darwin') {
    const { stdout } = await execute('/usr/bin/osascript', ['-e', script, message + '\n' + expected], options)
    return stdout.replace(/\n$/, '')
  }
  if (process.platform === 'linux') {
    try {
      const { stdout } = await execute(
        '/usr/bin/zenity',
        ['--file-selection', '--title=' + message, '--filename=' + expected, '--file-filter=*.py'],
        options,
      )
      return stdout.replace(/\n$/, '')
    } catch (error) {
      if (error.code === 1 && !error.stderr) return ''
      throw error
    }
  }
  throw Error('unsupported')
}

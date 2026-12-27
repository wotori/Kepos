import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'

export function dataDirectory(home=homedir(),platform=process.platform) {
  const legacy=join(home,'Library/Application Support/QwenRunner')
  // Keep the original history in place on machines that already used Kepos.
  if(platform!=='linux'||existsSync(join(legacy,'conversations')))return legacy
  return join(home,'.local/share/kepos')
}

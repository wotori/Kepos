const fs = require('node:fs'), vm = require('node:vm')
const files = process.argv.slice(1)
for (const name of files.filter(n=>/\.m?js$/i.test(n))) {
  const source = fs.readFileSync(name,'utf8')
  let imports
  try {
    imports = new vm.SourceTextModule(source).dependencySpecifiers
  } catch {
    console.log(JSON.stringify([name,'syntax']))
    process.exit(0)
  }
  for(const dep of imports) {
    if (!dep.startsWith('.') && !dep.startsWith('/')) continue
    if(!dep.startsWith('./') || !files.includes(dep.slice(2))) {
      console.log(JSON.stringify([name,'dependency']))
      process.exit(0)
    }
  }
}
console.log("[]")

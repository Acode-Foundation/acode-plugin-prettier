const path = require('path');
const fs = require('fs');
const jszip = require('jszip');
const { pipeline } = require('node:stream/promises');

const iconFile = path.join(__dirname, '../icon.png');
const pluginJSON = path.join(__dirname, '../plugin.json');
const distFolder = path.join(__dirname, '../dist');
let readmeDotMd = path.join(__dirname, '../readme.md');

if (!fs.existsSync(readmeDotMd)) {
  readmeDotMd = path.join(__dirname, '../README.md');
}

// create zip file of dist folder

const zip = new jszip();

zip.file('icon.png', fs.readFileSync(iconFile));
zip.file('LICENSE', fs.readFileSync(path.join(__dirname, '../LICENSE')));
const manifest = JSON.parse(fs.readFileSync(pluginJSON, 'utf8'));
manifest.main = 'main.js';
manifest.files = fs.readdirSync(distFolder).filter(file => file !== 'main.js');
zip.file('plugin.json', JSON.stringify(manifest, null, 2));
zip.file('readme.md', fs.readFileSync(readmeDotMd));

loadFile('', distFolder);

// Publish the completed archive atomically so watch downloads never see a partial ZIP.
const archive = path.join(__dirname, '../dist.zip');
const temporaryArchive = `${archive}.tmp`;
pipeline(
  zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE' }),
  fs.createWriteStream(temporaryArchive),
).then(() => {
  fs.renameSync(temporaryArchive, archive);
  console.log('dist.zip written.');
}).catch(error => {
  fs.rmSync(temporaryArchive, { force: true });
  console.error(error);
  process.exitCode = 1;
});

function loadFile(root, folder) {
  const distFiles = fs.readdirSync(folder);
  distFiles.forEach((file) => {

    const stat = fs.statSync(path.join(folder, file));

    if (stat.isDirectory()) {
      zip.folder(file);
      loadFile(path.join(root, file), path.join(folder, file));
      return;
    }

    zip.file(path.join(root, file), fs.readFileSync(path.join(folder, file)));
  });
}

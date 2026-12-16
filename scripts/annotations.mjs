#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const target = join(root, 'annotations/annotations.json');

const strip = (fn) => fn.toString().replaceAll('/* @__PURE__ */ ', '');

export async function bundle(file = join(root, 'dist/annotations.mjs')) {
  const mod = await import(pathToFileURL(file).href);
  return `${JSON.stringify(
    {
      annotationsVersion: mod.annotationsVersion,
      bytes: mod.ANNOTATION_BYTES,
      keys: mod.ANNOTATION_KEYS,
      api: strip(mod.annotationApi),
      editor: strip(mod.annotationEditor),
      accept: strip(mod.acceptAnnotation),
    },
    null,
    2
  )}\n`;
}

export async function writeBundle() {
  writeFileSync(target, await bundle());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await writeBundle();
}

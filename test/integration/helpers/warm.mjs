export async function warmUp(chrome, { filePath, name, path, selector }) {
  const done = [];
  try {
    const page = await chrome.page({ filePath, name, after: (fn) => done.push(fn) });
    await page.goto(path);
    await page.until(() => document.title === 'ready');
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await page.press('a');
      if (await page.evaluate((s) => document.querySelector(s).value.length > 0, selector)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  } finally {
    for (const fn of done.reverse()) await fn();
  }
}

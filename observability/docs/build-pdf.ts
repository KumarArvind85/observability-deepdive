/**
 * Renders docs/guide.html to docs/skill-observability-guide.pdf with Playwright's Chromium.
 *   npm run docs:pdf
 */
import { chromium } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const html = fileURLToPath(new URL('./guide.html', import.meta.url));
const pdf = fileURLToPath(new URL('./skill-observability-guide.pdf', import.meta.url));

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(pathToFileURL(html).href, { waitUntil: 'load' });
  await page.waitForSelector('#seq svg');
  await page.pdf({
    path: pdf,
    format: 'A4',
    printBackground: true,
    displayHeaderFooter: true,
    headerTemplate: '<span></span>',
    footerTemplate:
      '<div style="font-size:8px;color:#57606a;width:100%;padding:0 16mm;display:flex;justify-content:space-between">' +
      '<span>Observability for AI agents in Playwright</span>' +
      '<span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>',
    margin: { top: '16mm', bottom: '18mm', left: '15mm', right: '15mm' },
  });
  console.log(`PDF written: ${pdf}`);
} finally {
  await browser.close();
}

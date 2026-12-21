import { createHash } from 'crypto';
import type { Browser } from 'puppeteer-core';
import { supabaseAdmin } from './supabase';
import { getQuoteByToken } from './db';

/**
 * Maakt een PDF van een pagina uit de app zelf.
 *
 * De vormgeving zit in het sjabloon van de aannemer, in HTML en CSS. Een PDF
 * daarvan maken kan alleen een browser goed: die kent de @page-regels, de
 * pagina-einden per blok en de lettertypen. Vandaar een browser op de server in
 * plaats van een PDF-bibliotheek, die van het document een plaatje zou maken.
 *
 * Op Vercel draait een uitgeklede Chromium uit @sparticuz/chromium; lokaal de
 * Chrome die al op de machine staat, zodat er niets extra's gedownload hoeft.
 */

/** Chrome-installaties die lokaal gebruikt kunnen worden. */
const LOKALE_BROWSERS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

async function startBrowser(): Promise<Browser> {
  const puppeteer = await import('puppeteer-core');

  // Op een server draait geen Chrome; daar komt hij uit het pakket
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    const chromium = (await import('@sparticuz/chromium')).default;
    return puppeteer.launch({
      args: chromium.args,
      executablePath: await chromium.executablePath(),
      headless: true,
    }) as unknown as Browser;
  }

  const { existsSync } = await import('node:fs');
  const lokaal = LOKALE_BROWSERS.find((pad) => pad && existsSync(pad));

  if (!lokaal) {
    throw new Error(
      'Geen Chrome gevonden om de PDF mee te maken. Zet CHROME_PATH in .env.local.'
    );
  }

  return puppeteer.launch({
    executablePath: lokaal,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  }) as unknown as Browser;
}

/**
 * Het adres waarop de gebruiker de download startte, zoals https://synbased.com.
 * De PDF-browser moet precies daar de pagina ophalen: de sessiecookie hoort
 * bij dat adres. Met APP_URL ging het mis zodra die ook maar iets anders was
 * (met of zonder www), en dan kwam de PDF-browser uit op het inloggen.
 */
export function requestOrigin(req: { headers: Record<string, string | string[] | undefined> }): string {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)?.split(',')[0].trim();
  const host = first(req.headers['x-forwarded-host']) || first(req.headers.host);
  if (!host) throw new Error('Onbekend adres voor de PDF');
  const proto = first(req.headers['x-forwarded-proto']) || (host.startsWith('localhost') ? 'http' : 'https');

  // Alleen het eigen domein, met of zonder www: de server mag niet zomaar
  // een ander adres gaan openen dat iemand in de aanvraag zet
  const own = new URL(process.env.APP_URL || process.env.NEXTAUTH_URL || `${proto}://${host}`).hostname.replace(/^www\./, '');
  const asked = host.split(':')[0].replace(/^www\./, '');
  if (asked !== own && asked !== 'localhost') throw new Error('Onbekend adres voor de PDF');

  return `${proto}://${host}`;
}

interface PdfOptions {
  /** De pagina in de app die afgedrukt wordt */
  url: string;
  /** De sessie van de gebruiker, zodat de pagina zijn gegevens mag ophalen */
  cookie?: string;
}

export async function renderPdf({ url, cookie }: PdfOptions): Promise<Buffer> {
  // Elke PDF een eigen browser, die daarna weer dicht gaat. Openhouden voor
  // de volgende kan niet: de sessie van de ene gebruiker zou dan blijven
  // hangen voor de volgende, en een afgeschermde omgeving per PDF kent de
  // Chromium op Vercel niet (die draait in één proces: "Target closed")
  const browser = await startBrowser();

  try {
    const page = await browser.newPage();

    // De sessie van de gebruiker als echte cookies in deze browser. Als losse
    // Cookie-header laten nieuwere Chrome-versies hem soms vallen, en dan komt
    // de pagina uit op het inloggen in plaats van op het document
    if (cookie) {
      const { hostname, protocol } = new URL(url);
      const cookies = cookie
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const at = part.indexOf('=');
          return {
            name: part.slice(0, at),
            value: part.slice(at + 1),
            domain: hostname,
            path: '/',
            secure: protocol === 'https:',
            httpOnly: true,
          };
        })
        // __Host-cookies mogen geen domein hebben; dat is alleen het CSRF-token,
        // en dat is voor het ophalen van een pagina niet nodig
        .filter((c) => c.name && !c.name.startsWith('__Host-'));
      await browser.setCookie(...cookies);
    }

    // Fouten op de pagina bewaren: lukt het niet, dan staat er wát er misging
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(String((error as Error)?.message || error)));

    // Metingen en statistieken horen niet in een PDF; dat scheelt laadtijd
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const address = request.url();
      if (address.includes('/_vercel/') || address.includes('vitals.vercel')) request.abort().catch(() => {});
      else request.continue().catch(() => {});
    });

    // Niet wachten tot het netwerk stil is: hieronder wordt al gewacht tot het
    // document er staat, met zijn plaatjes, lettertypes en indeling
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Doorgestuurd naar het inloggen: de sessie kwam niet mee
    if (!page.url().includes(new URL(url).pathname)) {
      throw new Error(`De PDF-pagina stuurde door naar ${new URL(page.url()).pathname}; de sessie kwam niet mee`);
    }

    // Het document wordt in stappen opgebouwd; wachten tot de blokken er staan,
    // of tot de pagina zegt dat het niet lukt
    try {
      await page.waitForSelector('[data-element], .empty-state', { timeout: 15000 });
    } catch {
      throw new Error(
        `Het document verscheen niet op de PDF-pagina${pageErrors.length ? `: ${pageErrors.join('; ')}` : ''}`
      );
    }
    const melding = await page.$eval('.empty-state', (el) => el.textContent?.trim() || '').catch(() => '');
    if (melding) throw new Error(`De PDF-pagina meldt: ${melding}`);

    // Een logo dat nog laadt zou als leeg vlak in de PDF komen
    await page.evaluate(async () => {
      await Promise.all(
        Array.from(document.images)
          .filter((img) => !img.complete)
          .map((img) => new Promise((klaar) => {
            img.addEventListener('load', klaar, { once: true });
            img.addEventListener('error', klaar, { once: true });
          }))
      );
      await (document as any).fonts?.ready;
    });

    // Pas als de lettertypes en plaatjes er zijn, staat vast hoeveel er op een
    // vel past. Het document verdeelt zichzelf dan over de vellen; daar moet
    // de PDF op wachten, anders valt hij midden in het opdelen
    await page.waitForSelector('[data-indeling="klaar"]', { timeout: 20000 }).catch(() => {
      // Een sjabloonloos document deelt niets op en meldt zich dus nooit klaar
    });

    // preferCSSPageSize houdt zich aan de @page-regel uit het eigen sjabloon
    const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
}

// ---------- Offertes: bewaard en vooraf gemaakt ----------

const BUCKET = 'documents';

/** Wat er van het bedrijf op een offerte staat; tellers als de nummering niet */
const TENANT_ON_PAPER = [
  'company_name', 'street_address', 'postal_code', 'city', 'email', 'phone', 'kvk', 'btw_number', 'iban',
  'logo_url', 'quote_conditions', 'terms_and_conditions', 'quote_template_html', 'paper_orientation',
] as const;

/** Wat er van de offerte niet op papier komt: hoe vaak hij bekeken is en waar hij staat */
const QUOTE_NOT_ON_PAPER = ['viewed_at', 'last_viewed_at', 'view_count', 'status', 'sent_at', 'sent_by', 'reminder_sent_at', 'updated_at'];

/**
 * Waar de PDF van deze versie van de offerte bewaard wordt. De versie volgt uit
 * alles wat er op papier staat: de offerte, de klant, de gegevens en het
 * sjabloon van het bedrijf. Verandert daar iets aan, dan is het een andere PDF.
 */
function quotePdfPath(quote: Record<string, any>, tenant: Record<string, any>) {
  const onPaper = {
    quote: Object.fromEntries(Object.entries(quote).filter(([key]) => !QUOTE_NOT_ON_PAPER.includes(key))),
    tenant: Object.fromEntries(TENANT_ON_PAPER.map((key) => [key, tenant[key] ?? null])),
  };
  const version = createHash('sha256').update(JSON.stringify(onPaper)).digest('hex').slice(0, 20);
  return { folder: `${quote.tenant_id}/pdf`, prefix: `offerte-${quote.id}-`, path: `${quote.tenant_id}/pdf/offerte-${quote.id}-${version}.pdf` };
}

/**
 * De PDF van een offerte zoals de klant hem ziet, getekend of niet. Is deze
 * versie al eens gemaakt, dan komt hij meteen uit de opslag; anders wordt hij
 * gemaakt en bewaard, en gaan oudere versies van deze offerte weg.
 *
 * quote en tenant zijn wat getQuoteByToken teruggeeft, met de blokken erin.
 */
export async function quotePdf(
  found: { quote: Record<string, any>; tenant: Record<string, any> },
  token: string,
  origin: string
): Promise<Buffer> {
  const { folder, prefix, path } = quotePdfPath(found.quote, found.tenant);
  const storage = supabaseAdmin.storage.from(BUCKET);

  const { data: saved } = await storage.download(path);
  if (saved) return Buffer.from(await saved.arrayBuffer());

  // De pagina van de klant zelf, op ware grootte; met ?pdf=1 telt hij niet als geopend
  const pdf = await renderPdf({ url: `${origin}/public/quotes/${token}?pdf=1` });

  // Bewaren mag mislukken: dan wordt hij de volgende keer gewoon opnieuw gemaakt
  try {
    await storage.upload(path, pdf, { contentType: 'application/pdf', upsert: true });
    const { data: files } = await storage.list(folder, { search: prefix });
    const old = (files || []).map((file) => `${folder}/${file.name}`).filter((file) => file !== path && file.split('/').pop()!.startsWith(prefix));
    if (old.length) await storage.remove(old);
  } catch (error) {
    console.error('PDF bewaren mislukt:', error);
  }

  return pdf;
}

/**
 * Maakt de PDF van een offerte alvast, zodat de klant hem meteen krijgt als hij
 * op Downloaden klikt. Voor na het versturen en het tekenen, op de achtergrond
 * (waitUntil): de aanvraag zelf wacht er niet op. Mislukt het, dan wordt hij
 * bij het downloaden alsnog gemaakt.
 */
export async function prepareQuotePdf(token: string, origin: string): Promise<void> {
  try {
    const found = await getQuoteByToken(token);
    if (found) await quotePdf(found, token, origin);
  } catch (error) {
    console.error('PDF vooraf maken mislukt:', error);
  }
}

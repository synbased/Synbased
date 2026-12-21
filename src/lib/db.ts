import { supabaseAdmin } from './supabase';
import type { Customer, DocumentBlock, DocumentElement, Expense, ExpenseLine, Invoice, Project, ProjectInstallment, Quote, Tenant, Note, Product } from './supabase';
import type { PurchaseVatType, SalesVatType } from './constants';
import { calculateDocumentTotal, calculateElementTotals, formatCurrency, lineTotal, roundPrice, roundQuantity } from './utils';
import { copyBlocks } from './blocks';
import { isCreditNote, isFinalInvoice } from './invoices';
import { isCountable, nextNumber } from './numbering';
import { removeDocument, uploadDocument, type IncomingFile } from './storage';
import { isVatDeductible } from './expenses';

// Use supabaseAdmin for all database operations since we handle auth via NextAuth
const supabase = supabaseAdmin;

// Helper function to get updated_at timestamp
const now = () => new Date().toISOString();

/**
 * Vandaag in Nederland, als jjjj-mm-dd. De server draait op Greenwich-tijd,
 * dus daar is het 's avonds al de volgende dag — en zou een factuur die om
 * elf uur 's avonds gemaakt wordt de datum van morgen krijgen.
 */
export const vandaagHier = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date());

/** Een aantal dagen bij een datum van de vorm jjjj-mm-dd. */
export const dagenErbij = (datum: string, aantal: number) => {
  const [jaar, maand, dag] = datum.split('-').map(Number);
  return new Date(Date.UTC(jaar, maand - 1, dag + aantal)).toISOString().split('T')[0];
};

/** Offertes en facturen zijn identiek opgebouwd, alleen de tabellen verschillen. */
type Soort = 'quote' | 'invoice';

function tablesFor(soort: Soort) {
  return soort === 'quote'
    ? { blocksTable: 'quote_blocks', elementsTable: 'quote_elements', itemsTable: 'quote_items', parentKey: 'quote_id' }
    : { blocksTable: 'invoice_blocks', elementsTable: 'invoice_elements', itemsTable: 'invoice_items', parentKey: 'invoice_id' };
}

/**
 * Slaat de blokken van een offerte of factuur op. Bestaande blokken gaan er
 * eerst uit; elementen en regels verdwijnen mee door de cascade. Daarna gaan
 * de blokken erin, met hun elementen en de regels van elke prijstabel.
 */
async function saveBlocks(
  soort: Soort,
  parentId: number | string,
  tenantId: string,
  blocks: DocumentBlock[]
) {
  const { blocksTable, elementsTable, itemsTable, parentKey } = tablesFor(soort);

  const { error: deleteError } = await supabase
    .from(blocksTable)
    .delete()
    .eq(parentKey, parentId)
    .eq('tenant_id', tenantId);

  if (deleteError) throw deleteError;

  if (blocks.length === 0) return;

  const { data: savedBlocks, error: blockError } = await supabase
    .from(blocksTable)
    .insert(
      blocks.map((block, index) => ({
        [parentKey]: parentId,
        tenant_id: tenantId,
        title: (block.title || '').trim(),
        position: index,
      }))
    )
    .select('id, position');

  if (blockError) throw blockError;

  // De ids komen niet gegarandeerd op volgorde terug, dus koppelen we op
  // position — die hebben we hierboven zelf gezet
  const blockIdByPosition = new Map<number, number>(
    (savedBlocks || []).map((row: any) => [row.position, row.id])
  );

  const elementRows: any[] = [];

  blocks.forEach((block, blockIndex) => {
    const blockId = blockIdByPosition.get(blockIndex);
    if (!blockId) return;

    block.elements.forEach((element, elementIndex) => {
      elementRows.push({
        block_id: blockId,
        tenant_id: tenantId,
        kind: element.kind,
        body: element.kind === 'tekst' || element.kind === 'kop' ? element.body || null : null,
        tax_percentage: Number(element.tax_percentage) || 0,
        discount_percentage: Number(element.discount_percentage) || 0,
        show_quantity: !!element.show_quantity,
        vat_type: ['reverse_charge', 'eu', 'export'].includes(element.vat_type || '') ? element.vat_type : 'normal',
        position: elementIndex,
      });
    });
  });

  if (elementRows.length === 0) return;

  const { data: savedElements, error: elementError } = await supabase
    .from(elementsTable)
    .insert(elementRows)
    .select('id, block_id, position');

  if (elementError) {
    console.error(`Elementen van ${soort} ${parentId} niet op te slaan —`, elementError);
    throw describeElementError(elementError) || elementError;
  }

  // Terugkoppelen op de combinatie blok en plek binnen dat blok
  const elementIdByKey = new Map<string, number>(
    (savedElements || []).map((row: any) => [`${row.block_id}-${row.position}`, row.id])
  );

  const itemRows = blocks.flatMap((block, blockIndex) => {
    const blockId = blockIdByPosition.get(blockIndex);
    if (!blockId) return [];

    return block.elements.flatMap((element, elementIndex) => {
      if (element.kind !== 'prijstabel') return [];

      const elementId = elementIdByKey.get(`${blockId}-${elementIndex}`);
      if (!elementId) return [];

      return element.items.map((item, itemIndex) => ({
        element_id: elementId,
        tenant_id: tenantId,
        description: (item.description || '').trim(),
        is_heading: !!item.is_heading,
        quantity: item.is_heading ? 0 : roundQuantity(item.quantity),
        unit: item.is_heading ? null : item.unit || null,
        price: item.is_heading ? 0 : roundPrice(item.price),
        total: lineTotal(item),
        position: itemIndex,
      }));
    });
  });

  if (itemRows.length > 0) {
    const { error: itemsError } = await supabase.from(itemsTable).insert(itemRows);
    if (itemsError) throw itemsError;
  }
}

const byPosition = (a: any, b: any) => (a.position ?? 0) - (b.position ?? 0);

/** Zet de genest opgehaalde blokken, elementen en regels op volgorde. */
function sortBlocks(blocks: any[] | null | undefined) {
  if (!blocks) return [];

  return [...blocks].sort(byPosition).map((block) => ({
    ...block,
    elements: [...(block.elements || [])].sort(byPosition).map((element: any) => ({
      ...element,
      items: [...(element.items || [])].sort(byPosition),
    })),
  }));
}

const ELEMENT_COLUMNS = 'id, kind, body, tax_percentage, discount_percentage, show_quantity, vat_type, position';
const ITEM_COLUMNS = 'id, description, is_heading, quantity, unit, price, total, position';

/** De klantvelden die bij een offerte, factuur of notitie meekomen. */
const CUSTOMER_SUMMARY = 'id, name, first_name, middle_name, last_name, company_name, customer_number, email';

/**
 * PostgREST kent de elementen-tabellen niet als MIGRATION.sql nog niet
 * gedraaid heeft: dan komt er 42P01 (tabel bestaat niet) of PGRST200
 * (geen relatie gevonden) terug in plaats van rijen.
 */
function isMissingElementsTable(error: any): boolean {
  return error?.code === 'PGRST200' || error?.code === '42P01';
}

const MIGRATION_NEEDED =
  'De database mist de elementen-tabellen. Draai MIGRATION.sql in de Supabase SQL-editor.';

const KIND_NOT_ALLOWED =
  'De database kent nog niet alle elementtypes. Draai MIGRATION.sql in de Supabase SQL-editor.';

/**
 * Maakt van een schemafout bij het opslaan van elementen een melding die zegt
 * wat er te doen valt, in plaats van de kale tekst van Postgres. Geeft null
 * terug als de fout niets met het schema te maken heeft.
 */
function describeElementError(error: any): Error | null {
  if (isMissingElementsTable(error)) return new Error(MIGRATION_NEEDED);

  // 23514 is een geweigerde CHECK. In de praktijk is dat een 'kind' dat de
  // database nog niet toestaat omdat zijn check ouder is dan de code; een
  // onbekend type is er dan al door validateBlocks uitgehaald.
  if (error?.code === '23514') return new Error(KIND_NOT_ALLOWED);

  return null;
}

/**
 * Haalt de blokken van een offerte of factuur op, met de elementen en de regels
 * van elke prijstabel erin. Dit gebeurt los van het document zelf: zo blijft
 * duidelijk waar een fout vandaan komt, en kan een database die de elementen
 * nog niet heeft terugvallen op de oude vorm.
 */
async function fetchBlocks(soort: Soort, parentId: number | string, tenantId: string) {
  const { blocksTable, elementsTable, itemsTable, parentKey } = tablesFor(soort);

  const { data, error } = await supabase
    .from(blocksTable)
    .select(
      `id, title, position, elements:${elementsTable}(${ELEMENT_COLUMNS}, items:${itemsTable}(${ITEM_COLUMNS}))`
    )
    .eq(parentKey, parentId)
    .eq('tenant_id', tenantId);

  if (!error) return sortBlocks(data);
  if (!isMissingElementsTable(error)) throw error;

  return fetchLegacyBlocks(soort, parentId, tenantId);
}

/**
 * Leest de blokken zoals ze eruitzagen vóór MIGRATION.sql: een blok was zelf
 * tekst of prijstabel, en de regels hingen aan het blok. Elk blok
 * wordt hier één element — precies wat de migratie ook doet — zodat een offerte
 * uit een nog niet bijgewerkte database toch te openen is.
 */
async function fetchLegacyBlocks(soort: Soort, parentId: number | string, tenantId: string) {
  const { blocksTable, itemsTable, parentKey } = tablesFor(soort);

  const { data, error } = await supabase
    .from(blocksTable)
    .select(
      `id, title, position, kind, body, tax_percentage, discount_percentage, items:${itemsTable}(${ITEM_COLUMNS})`
    )
    .eq(parentKey, parentId)
    .eq('tenant_id', tenantId);

  // Ook de oude vorm past niet: dan is er echt iets mis met het schema
  if (error) {
    console.error(`Blokken van ${soort} ${parentId} niet leesbaar —`, error);
    throw new Error(MIGRATION_NEEDED);
  }

  return [...(data || [])].sort(byPosition).map((block: any) => ({
    id: block.id,
    title: block.title || '',
    position: block.position,
    elements: [
      {
        kind: block.kind === 'tekst' ? 'tekst' : 'prijstabel',
        body: block.body ?? null,
        tax_percentage: Number(block.tax_percentage) || 0,
        discount_percentage: Number(block.discount_percentage) || 0,
        show_quantity: false,
        vat_type: 'normal',
        position: 0,
        items: [...(block.items || [])].sort(byPosition),
      },
    ],
  }));
}

// Tenants: bedrijfsgegevens van de aannemer zelf
export async function getTenant(tenantId: string) {
  const { data, error } = await supabase
    .from('tenants')
    .select('*')
    .eq('id', tenantId)
    .single();

  if (error) throw error;
  return data as Tenant;
}

export async function updateTenant(tenantId: string, updates: Partial<Tenant>) {
  const { data, error } = await supabase
    .from('tenants')
    .update({ ...updates, updated_at: now() })
    .eq('id', tenantId)
    .select()
    .single();

  if (error) throw error;
  return data as Tenant;
}

/**
 * Pakt het eerstvolgende nummer uit de eigen nummering van de aannemer en zet
 * de teller door. Geeft null terug als er geen nummering is ingesteld.
 *
 * De teller wordt alleen opgehoogd als hij nog op hetzelfde nummer staat als
 * bij het lezen. Slaan twee mensen tegelijk op, dan krijgt de tweede geen rij
 * terug en probeert hij het opnieuw met het volgende nummer — zo krijgen twee
 * facturen nooit hetzelfde nummer.
 */
export async function takeDocumentNumber(tenantId: string, soort: Soort): Promise<string | null> {
  const column = soort === 'quote' ? 'quote_number_next' : 'invoice_number_next';

  for (let poging = 0; poging < 5; poging++) {
    const { data, error } = await supabase
      .from('tenants')
      .select(column)
      .eq('id', tenantId)
      .single();

    if (error) throw error;

    const stored = (data as any)?.[column];
    if (!isCountable(stored)) return null;

    const number = String(stored).trim();

    const { data: updated, error: updateError } = await supabase
      .from('tenants')
      .update({ [column]: nextNumber(number), updated_at: now() })
      .eq('id', tenantId)
      .eq(column, stored)
      .select('id');

    if (updateError) throw updateError;
    if (updated && updated.length > 0) return number;
  }

  throw new Error('Kon geen nummer toekennen. Probeer het opnieuw.');
}

/**
 * Geeft een nummer terug aan de teller als het het laatst uitgedeelde was, zodat
 * het volgende document het weer krijgt en er geen gat in de reeks valt. Staat
 * de teller al verder, dan gebeurt er niets: dat nummer komt niet meer terug.
 */
export async function releaseDocumentNumber(tenantId: string, soort: Soort, number?: string | null) {
  if (!number || !isCountable(number)) return;

  const column = soort === 'quote' ? 'quote_number_next' : 'invoice_number_next';
  const value = number.trim();

  const { error } = await supabase
    .from('tenants')
    .update({ [column]: value, updated_at: now() })
    .eq('id', tenantId)
    .eq(column, nextNumber(value));

  if (error) throw error;
}

/**
 * Zonder eigen nummering zet de eerste vastgelegde factuur de teller zelf op
 * FT plus een getal, verder dan de FT-nummers die er al zijn. Daarna telt hij
 * door zoals een eigen nummering, en staat hij ook bij Instellingen.
 */
async function startInvoiceNumbering(tenantId: string) {
  const tenant = await getTenant(tenantId);
  const stored = tenant.invoice_number_next;

  if ((stored || '').trim()) {
    throw new Error('Het volgende factuurnummer bij Instellingen eindigt niet op cijfers, dus het systeem kan niet verder tellen. Pas het daar aan.');
  }

  const { data, error } = await supabase
    .from('invoices')
    .select('invoice_number')
    .eq('tenant_id', tenantId)
    .like('invoice_number', 'FT%');

  if (error) throw error;

  const highest = Math.max(
    10000,
    ...(data || []).map(row => Number(/^FT(\d+)$/.exec(row.invoice_number || '')?.[1]) || 0)
  );

  // Alleen als hij nog leeg is; was iemand anders net eerder, dan telt die teller
  let query = supabase
    .from('tenants')
    .update({ invoice_number_next: `FT${highest + 1}`, updated_at: now() })
    .eq('id', tenantId);
  query = stored === null ? query.is('invoice_number_next', null) : query.eq('invoice_number_next', stored);

  const { error: updateError } = await query;
  if (updateError) throw updateError;
}

/**
 * Geeft een factuur zijn nummer, op het moment dat hij vastgelegd wordt. Een
 * concept heeft nog geen nummer: zo kan een concept weg zonder dat er een gat
 * in de reeks valt, en lopen de nummers van verstuurde facturen altijd door.
 * Heeft de factuur al een nummer, dan blijft dat.
 */
export async function assignInvoiceNumber(id: string | number, tenantId: string): Promise<string> {
  const { data: current, error } = await supabase
    .from('invoices')
    .select('invoice_number')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .single();

  if (error) throw error;
  if (current.invoice_number) return current.invoice_number;

  let number = await takeDocumentNumber(tenantId, 'invoice');
  if (!number) {
    await startInvoiceNumbering(tenantId);
    number = await takeDocumentNumber(tenantId, 'invoice');
  }
  if (!number) throw new Error('Kon geen factuurnummer toekennen. Probeer het opnieuw.');

  const { data: updated, error: updateError } = await supabase
    .from('invoices')
    .update({ invoice_number: number, updated_at: now() })
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .is('invoice_number', null)
    .select('invoice_number');

  if (updateError) throw updateError;
  if (updated && updated.length > 0) return number;

  // Tegelijk al een nummer gekregen, bijvoorbeeld door twee keer klikken: dit
  // nummer gaat terug en het nummer dat er al staat blijft
  await releaseDocumentNumber(tenantId, 'invoice', number);
  return assignInvoiceNumber(id, tenantId);
}

/**
 * Het nummer waaronder een offerte of factuur opgeslagen wordt. Heeft iemand in
 * het scherm zelf een ander nummer ingetypt, dan wint dat en blijft de teller
 * staan waar hij staat.
 */
export async function resolveDocumentNumber(
  tenantId: string,
  soort: Soort,
  submitted?: string | null
): Promise<string> {
  const typed = (submitted || '').trim();
  const tenant = await getTenant(tenantId);
  const counter = (soort === 'quote' ? tenant.quote_number_next : tenant.invoice_number_next) || '';

  if (typed && typed !== counter.trim()) return typed;

  return (await takeDocumentNumber(tenantId, soort)) || typed;
}

// Customers
export async function getCustomers(tenantId: string) {
  const { data, error } = await supabase
    .from('customers')
    .select('*')
    .eq('tenant_id', tenantId)
    // Op klantnummer; wie er nog geen heeft komt onderaan
    .order('customer_number', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false });

  if (error) throw error;
  return data as Customer[];
}

export async function getCustomer(id: string | number, tenantId: string) {
  const { data, error } = await supabase
    .from('customers')
    .select('*')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .single();

  if (error) throw error;
  return data as Customer;
}

export async function createCustomer(customer: Omit<Customer, 'id' | 'created_at' | 'updated_at'>) {
  const { data, error } = await supabase
    .from('customers')
    .insert({ ...customer, updated_at: now() })
    .select()
    .single();

  if (error) throw error;
  return data as Customer;
}

export async function updateCustomer(id: string | number, tenantId: string, updates: Partial<Customer>) {
  const { data, error } = await supabase
    .from('customers')
    .update({ ...updates, updated_at: now() })
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select()
    .single();

  if (error) throw error;
  return data as Customer;
}

export async function deleteCustomer(id: string | number, tenantId: string) {
  // Een klant met offertes of facturen mag niet zomaar verdwijnen
  const { data: invoices, error: invoicesError } = await supabase
    .from('invoices')
    .select('id')
    .eq('customer_id', id)
    .eq('tenant_id', tenantId)
    .limit(1);

  if (invoicesError) throw invoicesError;

  if (invoices && invoices.length > 0) {
    throw new Error('Deze klant heeft nog facturen en kan niet verwijderd worden');
  }

  const { data: quotes, error: quotesError } = await supabase
    .from('quotes')
    .select('id')
    .eq('customer_id', id)
    .eq('tenant_id', tenantId)
    .limit(1);

  if (quotesError) throw quotesError;

  if (quotes && quotes.length > 0) {
    throw new Error('Deze klant heeft nog offertes en kan niet verwijderd worden');
  }

  const { error: notesError } = await supabase
    .from('notes')
    .delete()
    .eq('customer_id', id)
    .eq('tenant_id', tenantId);

  if (notesError) throw notesError;

  const { error } = await supabase
    .from('customers')
    .delete()
    .eq('id', id)
    .eq('tenant_id', tenantId);

  if (error) throw error;
  return { success: true };
}

// Projects
export async function getProjects(tenantId: string) {
  const { data, error } = await supabase
    .from('projects')
    .select(`*, customer:customers(${CUSTOMER_SUMMARY})`)
    .eq('tenant_id', tenantId)
    // Nieuwste bovenaan
    .order('created_at', { ascending: false });

  if (error) throw error;
  return data as (Project & { customer: Partial<Customer> | null })[];
}

export async function getProject(id: string | number, tenantId: string) {
  const { data, error } = await supabase
    .from('projects')
    .select('*, customer:customers(*)')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (error) throw error;
  if (!data) throw new Error('Project niet gevonden');
  return data as Project & { customer: Customer | null };
}

/** De velden van een project die iemand zelf invult */
type ProjectInput = Pick<Project, 'name' | 'customer_id' | 'status' | 'address' | 'start_date' | 'end_date' | 'description'>;

/**
 * Een klant of project waar iets naar verwijst, moet van hetzelfde bedrijf
 * zijn. De app werkt met de service role, dus de database houdt dat niet
 * tegen; zonder deze controle kan een id van een ander bedrijf ingevuld
 * worden, en komen diens gegevens via de koppeling mee terug.
 */
export async function checkReferences(tenantId: string, refs: { customer_id?: unknown; project_id?: unknown }) {
  const checks = [
    { id: refs.customer_id, table: 'customers', problem: 'Deze klant bestaat niet' },
    { id: refs.project_id, table: 'projects', problem: 'Dit project bestaat niet' },
  ];
  for (const { id, table, problem } of checks) {
    if (id === undefined || id === null || id === '') continue;
    const { data, error } = await supabase.from(table).select('id').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (error || !data) throw new Error(problem);
  }
}

export async function createProject(tenantId: string, fields: ProjectInput) {
  await checkReferences(tenantId, fields);
  const { data, error } = await supabase
    .from('projects')
    .insert({ ...fields, tenant_id: tenantId, updated_at: now() })
    .select()
    .single();

  if (error) throw error;
  return data as Project;
}

export async function updateProject(id: string | number, tenantId: string, fields: Partial<ProjectInput>) {
  await checkReferences(tenantId, fields);
  const { data, error } = await supabase
    .from('projects')
    .update({ ...fields, updated_at: now() })
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select()
    .single();

  if (error) throw error;
  return data as Project;
}

/** Een project weg; wat erbij hoorde blijft bestaan, alleen zonder project */
export async function deleteProject(id: string | number, tenantId: string) {
  const { error } = await supabase.from('projects').delete().eq('id', id).eq('tenant_id', tenantId);
  if (error) throw error;
  return { success: true };
}

/**
 * Per offerte of factuur het bedrag exclusief btw, uit de prijstabellen. Het
 * totaal op een offerte of factuur is inclusief btw; voor de marge van een
 * project telt wat er zonder btw overblijft.
 */
async function documentBases(soort: Soort, ids: number[], tenantId: string): Promise<Map<number, number>> {
  return sumPriceTables(soort, ids, tenantId, (parentId) => parentId);
}

/** Het btw-tarief en de soort btw van een prijstabel, als sleutel */
const rateKey = (element: { tax_percentage: number; vat_type?: string | null }) =>
  `${Number(element.tax_percentage)}|${element.vat_type || 'normal'}`;

/**
 * Het bedrag exclusief btw van de prijstabellen, opgeteld per sleutel: per
 * document, of per btw-tarief over alle documenten samen.
 */
async function sumPriceTables<K>(
  soort: Soort,
  ids: number[],
  tenantId: string,
  keyFor: (parentId: number, element: any) => K
): Promise<Map<K, number>> {
  const bases = new Map<K, number>();
  if (ids.length === 0) return bases;

  const { blocksTable, elementsTable, itemsTable, parentKey } = tablesFor(soort);
  const { data, error } = await supabase
    .from(blocksTable)
    .select(`${parentKey}, elements:${elementsTable}(kind, tax_percentage, discount_percentage, vat_type, items:${itemsTable}(quantity, price, is_heading))`)
    .eq('tenant_id', tenantId)
    .in(parentKey, ids);
  if (error) throw error;

  for (const block of (data || []) as any[]) {
    for (const element of block.elements || []) {
      if (element.kind !== 'prijstabel') continue;
      const totals = calculateElementTotals(element);
      const key = keyFor(block[parentKey], element);
      bases.set(key, cents((bases.get(key) || 0) + totals.subtotal - totals.discount));
    }
  }
  return bases;
}

/**
 * Een project met alles wat erbij hoort, en de cijfers: geoffreerd (wat er
 * goedgekeurd is), gefactureerd (vastgelegde facturen) en de kosten, alles
 * exclusief btw, met de marge die overblijft. Per goedgekeurde offerte ook
 * hoeveel procent er al gefactureerd is, voor de termijnfacturen.
 */
export async function getProjectOverview(id: string | number, tenantId: string) {
  const project = await getProject(id, tenantId);

  const [quotes, invoices, expenses, notes] = await Promise.all([
    supabase.from('quotes').select('id, quote_number, quote_date, total, status').eq('tenant_id', tenantId).eq('project_id', id).order('quote_date', { ascending: false }),
    supabase.from('invoices').select('id, invoice_number, invoice_date, total, status, quote_id, credit_for_invoice_id').eq('tenant_id', tenantId).eq('project_id', id).order('created_at', { ascending: false }),
    supabase.from('expenses').select('id, supplier, expense_date, category, total_excl, total, status').eq('tenant_id', tenantId).eq('project_id', id).order('expense_date', { ascending: false }),
    supabase.from('notes').select('id, title, updated_at, created_at').eq('tenant_id', tenantId).eq('project_id', id).order('updated_at', { ascending: false }),
  ]);
  for (const result of [quotes, invoices, expenses, notes]) if (result.error) throw result.error;

  const quoteBases = await documentBases('quote', (quotes.data || []).map((q: any) => q.id), tenantId);
  const invoiceBases = await documentBases('invoice', (invoices.data || []).map((i: any) => i.id), tenantId);

  const quoteRows = (quotes.data || []).map((quote: any) => ({ ...quote, base: quoteBases.get(quote.id) || 0 }));
  const invoiceRows = (invoices.data || []).map((invoice: any) => ({ ...invoice, base: invoiceBases.get(invoice.id) || 0 }));
  const finalInvoices = invoiceRows.filter(invoice => invoice.status !== 'draft' && invoice.status !== 'cancelled');

  const quoted = cents(quoteRows.filter(q => q.status === 'approved').reduce((sum, q) => sum + q.base, 0));
  const invoiced = cents(finalInvoices.reduce((sum, i) => sum + i.base, 0));
  const costs = cents((expenses.data || []).reduce((sum: number, e: any) => sum + (Number(e.total_excl) || 0), 0));

  // Het termijnschema, met per termijn de status van zijn factuur
  const { data: installments, error: installmentsError } = await supabase
    .from('project_installments')
    .select('id, project_id, quote_id, label, percentage, position, invoice_id')
    .eq('tenant_id', tenantId)
    .eq('project_id', id)
    .order('position');
  if (installmentsError) throw installmentsError;

  // Per goedgekeurde offerte: hoeveel er al gefactureerd is, ook concepten
  // meegeteld. Een termijnfactuur telt met het percentage van zijn termijn,
  // een andere factuur met zijn deel van het bedrag
  const scheduledPercentage = new Map<number, number>(
    (installments || []).filter((row: any) => row.invoice_id).map((row: any) => [row.invoice_id, Number(row.percentage)])
  );
  const progress = quoteRows
    .filter(q => q.status === 'approved' && q.base > 0)
    .map(q => {
      const billedInvoices = invoiceRows.filter(i => i.quote_id === q.id && i.status !== 'cancelled');
      const billed = billedInvoices.reduce((sum, i) => sum + i.base, 0);
      const percentage = billedInvoices.reduce((sum, i) => sum + (scheduledPercentage.get(i.id) ?? (i.base / q.base) * 100), 0);
      return { quote_id: q.id, quote_number: q.quote_number, base: q.base, billed: cents(billed), percentage: Math.round(percentage * 100) / 100 };
    });

  const scheduleQuote = quoteRows.find(q => q.id === installments?.[0]?.quote_id) || null;
  // Komt het schema op 100%, dan krijgt de laatste termijn de rest, net als zijn factuur
  const rows = installments || [];
  const fullSchedule = Math.abs(rows.reduce((sum: number, row: any) => sum + Number(row.percentage), 0) - 100) < 0.001;
  let scheduled = 0;
  const schedule = rows.map((row: any, index: number) => {
    const invoice = invoiceRows.find(i => i.id === row.invoice_id);
    const share = scheduleQuote ? cents((scheduleQuote.base * Number(row.percentage)) / 100) : 0;
    const amount = scheduleQuote && fullSchedule && index === rows.length - 1 ? cents(scheduleQuote.base - scheduled) : share;
    scheduled += share;
    return {
      ...row,
      percentage: Number(row.percentage),
      amount,
      invoice: invoice ? { id: invoice.id, invoice_number: invoice.invoice_number, status: invoice.status } : null,
    };
  });

  return {
    project,
    schedule,
    scheduleQuote: scheduleQuote ? { id: scheduleQuote.id, quote_number: scheduleQuote.quote_number, status: scheduleQuote.status } : null,
    quotes: quoteRows,
    invoices: invoiceRows,
    expenses: expenses.data || [],
    notes: notes.data || [],
    totals: { quoted, invoiced, costs, margin: cents(invoiced - costs) },
    progress,
  };
}

/**
 * Een termijnfactuur: een percentage van een goedgekeurde offerte, als concept.
 * Elke prijstabel van de offerte wordt één regel van dat percentage, met
 * hetzelfde btw-tarief en dezelfde soort, zodat de btw klopt. Meer dan de hele
 * offerte factureren kan niet.
 */
export async function createInstallmentInvoice(
  projectId: string | number,
  tenantId: string,
  { quoteId, percentage, label }: { quoteId: number; percentage: number; label: string }
) {
  if (!(percentage > 0 && percentage <= 100)) throw new Error('Kies een percentage tussen 1 en 100');

  const project = await getProject(projectId, tenantId);
  const quote = await getQuote(quoteId, tenantId);
  if (quote.project_id !== project.id) throw new Error('Deze offerte hoort niet bij dit project');
  if (quote.status !== 'approved') throw new Error('Deze offerte is nog niet goedgekeurd door de klant');

  // Per btw-tarief één regel; tabellen met hetzelfde tarief tellen samen
  const groups = new Map<string, { element: DocumentElement; base: number }>();
  for (const block of quote.blocks as DocumentBlock[]) {
    for (const element of block.elements) {
      if (element.kind !== 'prijstabel') continue;
      const totals = calculateElementTotals(element);
      const group = groups.get(rateKey(element)) || { element, base: 0 };
      groups.set(rateKey(element), { ...group, base: group.base + totals.subtotal - totals.discount });
    }
  }

  // Hoeveel procent er al gefactureerd is, zie getProjectOverview
  const { invoices, progress } = await getProjectOverview(projectId, tenantId);
  const quoteInvoices = invoices.filter((invoice: any) => invoice.quote_id === quote.id && invoice.status !== 'cancelled');
  const billedPercentage = progress.find(p => p.quote_id === quote.id)?.percentage || 0;

  const left = Math.round((100 - billedPercentage) * 100) / 100;
  if (percentage > left + 0.001) {
    throw new Error(left <= 0 ? `Deze offerte is al helemaal gefactureerd` : `Er is al ${billedPercentage}% van deze offerte gefactureerd; er kan nog ${left}% bij`);
  }

  // Elke termijn brengt het gefactureerde per tarief op zijn deel van de
  // offerte tot en met deze termijn. Zo stapelen afrondingen niet op, en komt
  // de laatste termijn precies op de offerte uit
  const billedByRate = await sumPriceTables(
    'invoice',
    quoteInvoices.map((invoice: any) => invoice.id),
    tenantId,
    (_parentId, element) => rateKey(element)
  );
  const upTo = billedPercentage + percentage;

  const elements = [...groups.entries()]
    .map(([key, { element, base }]) => {
      const target = upTo >= 100 - 0.001 ? cents(base) : cents((base * upTo) / 100);
      const price = cents(target - (billedByRate.get(key) || 0));
      // Bij meer tarieven staat erbij welk, zodat je ze uit elkaar houdt
      const suffix = groups.size > 1
        ? ` (${element.vat_type && element.vat_type !== 'normal' ? 'btw verlegd/buitenland' : `${element.tax_percentage}% btw`})`
        : '';
      return {
        kind: 'prijstabel' as const,
        body: null,
        tax_percentage: element.tax_percentage,
        discount_percentage: 0,
        show_quantity: false,
        vat_type: element.vat_type || 'normal',
        items: [{
          description: `${label || 'Termijn'}: ${percentage}% van offerte ${quote.quote_number}${suffix}`,
          is_heading: false,
          quantity: 1,
          unit: null,
          price,
        }],
      };
    })
    .filter(element => element.items[0].price !== 0);

  if (elements.length === 0) throw new Error('Deze offerte heeft geen bedragen om te factureren');

  const blocks: DocumentBlock[] = [{ title: '', elements: [{ ...emptyDataElement() }, ...elements] }];
  const today = vandaagHier();

  return createInvoice(
    {
      tenant_id: tenantId,
      customer_id: quote.customer_id,
      invoice_date: today,
      due_date: dagenErbij(today, await paymentDays(tenantId)),
      total: calculateDocumentTotal(blocks),
      status: 'draft',
      currency: quote.currency,
      intro_text: null,
      notes: null,
      quote_id: quote.id,
      project_id: project.id,
    } as Omit<Invoice, 'id' | 'created_at' | 'updated_at'>,
    blocks
  );
}

/** Na hoeveel dagen een nieuwe factuur vervalt: de instelling van het bedrijf, of 30 */
export async function paymentDays(tenantId: string): Promise<number> {
  const tenant = await getTenant(tenantId);
  return tenant.invoice_payment_days || 30;
}

/**
 * Het termijnschema van een project vastleggen: de termijnen over één offerte,
 * samen precies 100%. Termijnen die al een factuur hebben blijven zoals ze
 * zijn; de rest wordt vervangen door wat er nu ingevuld is.
 */
export async function saveInstallments(
  projectId: string | number,
  tenantId: string,
  quoteId: number,
  rows: { id?: number; label: string; percentage: number }[]
) {
  const project = await getProject(projectId, tenantId);
  const quote = await getQuote(quoteId, tenantId);
  if (quote.project_id !== project.id) throw new Error('Deze offerte hoort niet bij dit project');

  const { data: existing, error } = await supabase
    .from('project_installments')
    .select('id, label, percentage, position, invoice_id, quote_id')
    .eq('tenant_id', tenantId)
    .eq('project_id', project.id);
  if (error) throw error;

  const invoiced = (existing || []).filter((row: any) => row.invoice_id);
  if (invoiced.some((row: any) => row.quote_id !== quote.id)) {
    throw new Error('Er zijn al termijnen gefactureerd over een andere offerte');
  }

  const invoicedIds = new Set(invoiced.map((row: any) => row.id));
  const open = rows
    .filter(row => !row.id || !invoicedIds.has(row.id))
    .map(row => ({ label: String(row.label || '').trim(), percentage: Math.round((Number(row.percentage) || 0) * 100) / 100 }))
    .filter(row => row.percentage > 0);
  if (open.some(row => !row.label)) throw new Error('Geef elke termijn een omschrijving');

  const total = invoiced.reduce((sum: number, row: any) => sum + Number(row.percentage), 0) + open.reduce((sum, row) => sum + row.percentage, 0);
  if (Math.abs(total - 100) > 0.01) throw new Error(`De termijnen zijn samen ${Math.round(total * 100) / 100}%; dat moet 100% zijn`);

  const { error: deleteError } = await supabase
    .from('project_installments')
    .delete()
    .eq('tenant_id', tenantId)
    .eq('project_id', project.id)
    .is('invoice_id', null);
  if (deleteError) throw deleteError;

  if (open.length) {
    const { error: insertError } = await supabase.from('project_installments').insert(
      open.map((row, index) => ({
        tenant_id: tenantId,
        project_id: project.id,
        quote_id: quote.id,
        label: row.label,
        percentage: row.percentage,
        position: invoiced.length + index,
      }))
    );
    if (insertError) throw insertError;
  }
}

/** Een termijn uit het schema factureren: een concept van zijn percentage van de offerte */
export async function invoiceInstallment(projectId: string | number, tenantId: string, installmentId: string | number) {
  const { data: row, error } = await supabase
    .from('project_installments')
    .select('*')
    .eq('id', installmentId)
    .eq('tenant_id', tenantId)
    .eq('project_id', projectId)
    .maybeSingle();
  if (error) throw error;
  if (!row) throw new Error('Termijn niet gevonden');
  if (row.invoice_id) throw new Error('Deze termijn is al gefactureerd');
  if (!row.quote_id) throw new Error('De offerte van dit schema bestaat niet meer; leg de termijnen opnieuw vast');

  const invoice = await createInstallmentInvoice(projectId, tenantId, {
    quoteId: row.quote_id,
    percentage: Number(row.percentage),
    label: row.label,
  });

  const { error: updateError } = await supabase
    .from('project_installments')
    .update({ invoice_id: invoice.id })
    .eq('id', row.id);
  if (updateError) throw updateError;

  return invoice as Invoice & { installment?: ProjectInstallment };
}

/** Het element met de klant, het nummer en de datums bovenaan een document */
function emptyDataElement() {
  return { kind: 'gegevens' as const, body: null, tax_percentage: 21, discount_percentage: 0, show_quantity: false, vat_type: 'normal' as const, items: [] };
}

// Quotes
export async function getQuotes(tenantId: string, customerId?: number | string) {
  let query = supabase
    .from('quotes')
    .select(`
      *,
      customer:customers(${CUSTOMER_SUMMARY})
    `)
    .eq('tenant_id', tenantId)
    // Op offertenummer, nieuwste bovenaan
    .order('quote_number', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false });

  // Voor het overzicht bij één klant
  if (customerId) query = query.eq('customer_id', customerId);

  const { data, error } = await query;

  if (error) throw error;
  return data;
}

export async function getQuote(id: string | number, tenantId: string) {
  const { data, error } = await supabase
    .from('quotes')
    .select('*, customer:customers(*)')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (error) throw error;
  if (!data) throw new Error('Offerte niet gevonden');

  return { ...(data as any), blocks: await fetchBlocks('quote', id, tenantId) };
}

export async function createQuote(
  quote: Omit<Quote, 'id' | 'created_at' | 'updated_at'>,
  blocks: DocumentBlock[]
) {
  await checkReferences(quote.tenant_id, quote);
  const { data: quoteData, error: quoteError } = await supabase
    .from('quotes')
    .insert({ ...quote, updated_at: now() })
    .select()
    .single();

  if (quoteError) throw quoteError;

  await saveBlocks('quote', quoteData.id, quote.tenant_id, blocks);

  return quoteData as Quote;
}

export async function updateQuote(
  id: string | number,
  tenantId: string,
  updates: Partial<Quote>,
  blocks?: DocumentBlock[]
) {
  await checkReferences(tenantId, updates);
  const { data, error } = await supabase
    .from('quotes')
    .update({ ...updates, updated_at: now() })
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select()
    .single();

  if (error) throw error;

  // Blokken worden in hun geheel vervangen als ze meegestuurd zijn
  if (Array.isArray(blocks)) {
    await saveBlocks('quote', id, tenantId, blocks);
  }

  return data as Quote;
}

export async function deleteQuote(id: string | number, tenantId: string) {
  const { data: current } = await supabase
    .from('quotes')
    .select('quote_number')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  const { error } = await supabase
    .from('quotes')
    .delete()
    .eq('id', id)
    .eq('tenant_id', tenantId);

  if (error) throw error;

  // Was dit de laatste offerte, dan krijgt de volgende zijn nummer weer
  await releaseDocumentNumber(tenantId, 'quote', current?.quote_number);
  return { success: true };
}

/**
 * Zoekt een offerte op zijn publieke sleutel, voor de pagina waar de klant hem
 * bekijkt en ondertekent. Er is hier geen sessie: de sleutel is het enige
 * bewijs, dus er gaat niet meer mee dan die pagina nodig heeft. De tenant komt
 * apart mee voor het logo en het sjabloon.
 */
/** Een link-sleutel is een UUID; iets anders bestaat niet, en de database zou erover vallen */
const isToken = (token: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token);

export async function getQuoteByToken(token: string) {
  if (!isToken(token)) return null;
  const { data, error } = await supabase
    .from('quotes')
    .select(
      'id, tenant_id, quote_number, quote_date, valid_until, total, status, currency, ' +
        'signed_at, signed_name, signature_image, viewed_at, view_count, ' +
        'customer:customers(name, first_name, middle_name, last_name, company_name, street_address, postal_code, city)'
    )
    .eq('public_token', token)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  const quote = data as any;
  // Bedrijf en pagina's tegelijk: elke vraag aan de database kost een rondje
  const [tenant, blocks] = await Promise.all([getTenant(quote.tenant_id), fetchBlocks('quote', quote.id, quote.tenant_id)]);

  return {
    quote: { ...quote, blocks },
    tenant,
  };
}

/**
 * Een factuur via de sleutel uit de mail, voor de pagina waar de klant hem
 * bekijkt en betaalt. Zonder sessie, dus alleen wat die pagina nodig heeft.
 */
export async function getInvoiceByToken(token: string) {
  if (!isToken(token)) return null;
  const { data, error } = await supabase
    .from('invoices')
    .select(
      'id, tenant_id, invoice_number, invoice_date, due_date, total, status, currency, paid_at, ' +
        'customer:customers(name, first_name, middle_name, last_name, company_name, street_address, postal_code, city)'
    )
    .eq('public_token', token)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  const invoice = data as any;
  // Bedrijf, creditfactuur en pagina's tegelijk: elke vraag kost een rondje
  const [tenant, creditFor, blocks] = await Promise.all([
    getTenant(invoice.tenant_id),
    findCreditFor(invoice.id, invoice.tenant_id),
    fetchBlocks('invoice', invoice.id, invoice.tenant_id),
  ]);

  return {
    invoice: {
      ...invoice,
      blocks,
      credit_for_invoice_id: creditFor?.id ?? null,
      credit_for: creditFor,
    },
    tenant,
  };
}

/**
 * Bij een creditfactuur: de factuur die hij corrigeert. Los opgevraagd, en een
 * fout telt als "geen creditfactuur": de pagina die de klant opent en de
 * QR-code in de mail mogen niet stuk, ook niet als MIGRATION.sql onderdeel 16
 * nog niet gedraaid is.
 */
async function findCreditFor(invoiceId: number, tenantId: string) {
  const { data, error } = await supabase
    .from('invoices')
    .select('credit_for_invoice_id')
    .eq('id', invoiceId)
    .maybeSingle();
  if (error || !data?.credit_for_invoice_id) return null;

  const { data: original } = await supabase
    .from('invoices')
    .select('id, invoice_number')
    .eq('id', data.credit_for_invoice_id)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  return original ?? null;
}

/**
 * De klant heeft zijn offerte geopend: de eerste keer onthouden we, de laatste
 * keer en het aantal tellen door. Zo ziet de aannemer wanneer hij kan bellen.
 */
export async function recordQuoteView(id: number, viewCount: number, viewedAt: string | null) {
  const now = new Date().toISOString();
  await supabase
    .from('quotes')
    .update({ viewed_at: viewedAt || now, last_viewed_at: now, view_count: viewCount + 1 })
    .eq('id', id);
}

/**
 * Legt de handtekening van de klant vast. Een offerte kan maar één keer
 * getekend worden; daarna staat hij op goedgekeurd.
 */
export async function signQuote(token: string, name: string, signatureImage: string) {
  if (!isToken(token)) return null;
  const { data: existing, error: lookupError } = await supabase
    .from('quotes')
    .select('id, signed_at')
    .eq('public_token', token)
    .maybeSingle();

  if (lookupError) throw lookupError;
  if (!existing) return null;
  if (existing.signed_at) throw new Error('Deze offerte is al ondertekend');

  const { data, error } = await supabase
    .from('quotes')
    .update({
      signed_at: now(),
      signed_name: name,
      signature_image: signatureImage,
      status: 'approved',
      updated_at: now(),
    })
    .eq('public_token', token)
    .select('id, signed_at, signed_name')
    .single();

  if (error) throw error;
  return data;
}

// Invoices
export async function getInvoices(tenantId: string) {
  const { data, error } = await supabase
    .from('invoices')
    .select(`
      *,
      customer:customers(${CUSTOMER_SUMMARY})
    `)
    .eq('tenant_id', tenantId)
    // Concepten (nog zonder nummer) bovenaan, daarna op factuurnummer, nieuwste eerst
    .order('invoice_number', { ascending: false, nullsFirst: true })
    .order('created_at', { ascending: false });

  if (error) throw error;
  return data;
}

export async function getInvoice(id: string | number, tenantId: string) {
  const { data, error } = await supabase
    .from('invoices')
    .select('*, customer:customers(*)')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (error) throw error;
  if (!data) throw new Error('Factuur niet gevonden');

  const invoice = data as any;

  // De koppeling tussen een factuur en zijn creditfacturen, in beide richtingen
  const [{ data: creditNotes }, { data: original }] = await Promise.all([
    supabase
      .from('invoices')
      .select('id, invoice_number, status')
      .eq('credit_for_invoice_id', invoice.id)
      .eq('tenant_id', tenantId)
      .order('created_at'),
    invoice.credit_for_invoice_id
      ? supabase
          .from('invoices')
          .select('id, invoice_number')
          .eq('id', invoice.credit_for_invoice_id)
          .eq('tenant_id', tenantId)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  return {
    ...invoice,
    blocks: await fetchBlocks('invoice', id, tenantId),
    credit_notes: creditNotes || [],
    credit_for: original || null,
  };
}

export async function createInvoice(
  invoice: Omit<Invoice, 'id' | 'created_at' | 'updated_at'>,
  blocks: DocumentBlock[]
) {
  // Een nieuwe factuur is een concept zonder nummer; dat komt pas bij het
  // vastleggen (zie assignInvoiceNumber)
  await checkReferences(invoice.tenant_id, invoice);
  const { invoice_number, ...invoiceWithoutNumber } = invoice as any;

  const { data: invoiceData, error: invoiceError } = await supabase
    .from('invoices')
    .insert({ ...invoiceWithoutNumber, invoice_number: null, updated_at: now() })
    .select()
    .single();

  if (invoiceError) throw invoiceError;

  await saveBlocks('invoice', invoiceData.id, invoice.tenant_id, blocks);

  return invoiceData as Invoice;
}

/**
 * Bij btw verlegd en een levering binnen de EU moet het btw-nummer van de
 * klant op de factuur staan. Ontbreekt het, dan wordt een concept niet
 * vastgelegd; een factuur die al vastligt laten we met rust.
 */
async function checkVatNumber(id: string | number, tenantId: string) {
  const invoice = await getInvoice(id, tenantId);
  if (invoice.status !== 'draft' || invoice.customer?.btw_number) return;

  const needsNumber = (invoice.blocks as DocumentBlock[]).some(block =>
    block.elements.some(element => element.vat_type === 'reverse_charge' || element.vat_type === 'eu')
  );
  if (needsNumber) {
    throw new Error('Vul eerst het btw-nummer van de klant in. Bij btw verlegd of een levering binnen de EU moet dat op de factuur staan.');
  }
}

/**
 * Wat er van een factuur nog gecrediteerd kan worden: het bedrag min de
 * creditfacturen die al vastliggen (behalve except, de creditfactuur zelf).
 */
async function creditRoom(invoiceId: number, tenantId: string, except?: number | string) {
  const [{ data: original, error }, { data: credits, error: creditsError }] = await Promise.all([
    supabase.from('invoices').select('total').eq('id', invoiceId).eq('tenant_id', tenantId).single(),
    supabase.from('invoices').select('id, total, status').eq('tenant_id', tenantId).eq('credit_for_invoice_id', invoiceId),
  ]);
  if (error) throw error;
  if (creditsError) throw creditsError;

  const credited = (credits || [])
    .filter((credit: any) => String(credit.id) !== String(except) && isFinalInvoice(credit) && credit.status !== 'cancelled')
    .reduce((sum: number, credit: any) => sum + Math.abs(Number(credit.total) || 0), 0);
  return cents((Number(original.total) || 0) - credited);
}

/**
 * Een creditfactuur draait (een deel van) zijn factuur terug: een min-bedrag,
 * en samen met de eerdere creditfacturen nooit meer dan de factuur zelf. Een
 * vastliggende creditfactuur verandert niet meer, dus alleen concepten.
 */
async function checkCreditNote(id: string | number, tenantId: string, total?: number) {
  const { data: credit } = await supabase
    .from('invoices')
    .select('total, status, credit_for_invoice_id')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (!credit?.credit_for_invoice_id || credit.status !== 'draft') return;

  const amount = Number(total ?? credit.total) || 0;
  if (amount > 0) throw new Error('Een creditfactuur heeft een min-bedrag');

  const room = await creditRoom(credit.credit_for_invoice_id, tenantId, id);
  if (-amount > room + 0.005) {
    throw new Error(room <= 0
      ? 'Deze factuur is al helemaal gecrediteerd'
      : `Er kan van deze factuur nog ${formatCurrency(room)} gecrediteerd worden; haal regels weg of verlaag de bedragen`);
  }
}

export async function updateInvoice(
  id: string | number,
  tenantId: string,
  updates: Partial<Invoice>,
  blocks?: DocumentBlock[]
) {
  await checkReferences(tenantId, updates);
  // De betaaldatum volgt de status: op Betaald wordt het vandaag (of blijft
  // de datum van eerder), terug naar iets anders wist hem weer. Zo klopt de
  // omzet, hoe de factuur ook op Betaald komt
  if (updates.status !== undefined && updates.paid_at === undefined) {
    if (updates.status === 'paid') {
      const { data: current } = await supabase
        .from('invoices')
        .select('paid_at')
        .eq('id', id)
        .eq('tenant_id', tenantId)
        .maybeSingle();
      updates = { ...updates, paid_at: current?.paid_at || now() };
    } else {
      updates = { ...updates, paid_at: null };
    }
  }

  if (updates.total !== undefined || (updates.status !== undefined && updates.status !== 'draft')) {
    await checkCreditNote(id, tenantId, updates.total);
  }

  // Uit concept betekent vastleggen, en een vastliggende factuur heeft een nummer
  if (updates.status !== undefined && updates.status !== 'draft') {
    await checkVatNumber(id, tenantId);
    await assignInvoiceNumber(id, tenantId);
  }

  const { data, error } = await supabase
    .from('invoices')
    .update({ ...updates, updated_at: now() })
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select()
    .single();

  if (error) throw error;

  if (Array.isArray(blocks)) {
    await saveBlocks('invoice', id, tenantId, blocks);
  }

  return data as Invoice;
}

export async function deleteInvoice(id: string | number, tenantId: string) {
  // Een verstuurde factuur hoort in de boekhouding en blijft dus bestaan
  const { data: current } = await supabase
    .from('invoices')
    .select('status, invoice_number')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (current && isFinalInvoice(current)) {
    throw new Error('Een verstuurde factuur kan niet verwijderd worden. Maak een creditfactuur om hem terug te draaien.');
  }

  const { error } = await supabase
    .from('invoices')
    .delete()
    .eq('id', id)
    .eq('tenant_id', tenantId);

  if (error) throw error;

  // Een concept met een nummer (van vóór de nummering bij vastleggen, of een
  // mislukte verzending) geeft dat nummer terug als het het laatste was
  await releaseDocumentNumber(tenantId, 'invoice', current?.invoice_number);
  return { success: true };
}

/** Zet een offerte om in een factuur, inclusief alle regels. */
export async function convertQuoteToInvoice(quoteId: string | number, tenantId: string) {
  const quote = await getQuote(quoteId, tenantId);

  if (quote.converted_to_invoice_id) {
    throw new Error('Deze offerte is al omgezet naar een factuur');
  }

  // Pas een factuur als de klant akkoord is: ondertekend, of door de aannemer
  // zelf op Goedgekeurd gezet na een akkoord per mail of telefoon
  if (quote.status !== 'approved') {
    throw new Error('Deze offerte is nog niet goedgekeurd door de klant');
  }

  // Al (deels) gefactureerd met termijnen: dan zou de klant meer dan de offerte betalen
  const { data: billed, error: billedError } = await supabase
    .from('invoices')
    .select('id')
    .eq('tenant_id', tenantId)
    .eq('quote_id', quote.id)
    .neq('status', 'cancelled')
    .limit(1);
  if (billedError) throw billedError;
  if (billed?.length) {
    throw new Error('Van deze offerte zijn al termijnen gefactureerd. Factureer de rest via het termijnschema van het project.');
  }

  // Alle blokken gaan mee, inclusief hun eigen BTW-tarief, zodat de
  // splitsing tussen bijvoorbeeld 9% en 21% op de factuur intact blijft
  const blocks: DocumentBlock[] = copyBlocks(quote.blocks);

  const today = vandaagHier();

  const invoice = await createInvoice(
    {
      tenant_id: tenantId,
      customer_id: quote.customer_id,
      invoice_date: today,
      due_date: dagenErbij(today, await paymentDays(tenantId)),
      total: calculateDocumentTotal(blocks),
      status: 'draft',
      currency: quote.currency,
      intro_text: quote.intro_text,
      notes: quote.notes,
      quote_id: typeof quoteId === 'number' ? quoteId : parseInt(quoteId as string, 10),
      project_id: quote.project_id ?? null,
    } as Omit<Invoice, 'id' | 'created_at' | 'updated_at'>,
    blocks
  );

  await updateQuote(quoteId, tenantId, { converted_to_invoice_id: invoice.id });

  return invoice;
}

/**
 * Een creditfactuur bij een verstuurde factuur: dezelfde klant en regels, met
 * min-bedragen, als concept. Gaat het om een deel, dan haal je in het concept
 * de regels weg die niet teruggedraaid worden. Hij krijgt een eigen nummer uit
 * dezelfde reeks en verwijst naar de oorspronkelijke factuur.
 */
export async function createCreditNote(invoiceId: string | number, tenantId: string) {
  const invoice = await getInvoice(invoiceId, tenantId);

  if (!isFinalInvoice(invoice)) {
    throw new Error('Een concept kun je nog gewoon aanpassen; een creditfactuur is niet nodig');
  }
  if (isCreditNote(invoice)) {
    throw new Error('Van een creditfactuur kun je geen creditfactuur maken');
  }
  if ((await creditRoom(invoice.id, tenantId)) <= 0) {
    throw new Error('Deze factuur is al helemaal gecrediteerd');
  }

  const blocks: DocumentBlock[] = copyBlocks(invoice.blocks).map(block => ({
    ...block,
    elements: block.elements.map(element => ({
      ...element,
      items: element.items.map(item => (item.is_heading ? item : { ...item, price: -Number(item.price) || 0 })),
    })),
  }));

  const today = vandaagHier();

  return createInvoice(
    {
      tenant_id: tenantId,
      customer_id: invoice.customer_id,
      invoice_date: today,
      // Er valt niets te betalen, dus ook niets te laat; anders staat hij op het dashboard bij Verlopen
      due_date: null,
      total: calculateDocumentTotal(blocks),
      status: 'draft',
      currency: invoice.currency,
      intro_text: invoice.intro_text,
      notes: invoice.notes,
      credit_for_invoice_id: invoice.id,
      project_id: invoice.project_id ?? null,
    } as Omit<Invoice, 'id' | 'created_at' | 'updated_at'>,
    blocks
  );
}

/** Omzet en btw van één tarief */
/** Omzet en btw van één tarief en soort: gewoon, verlegd, EU of export */
export interface VatRate {
  rate: number;
  type: SalesVatType;
  base: number;
  vat: number;
}

/** Inkoop waarbij je de btw zelf aangeeft: rubriek 2a, 4b en 4a */
export interface SelfAssessedVat {
  type: Exclude<PurchaseVatType, 'normal'>;
  base: number;
  vat: number;
}

/** Eén factuur in het btw-overzicht, met zijn bedragen excl. en btw */
export interface VatInvoice {
  id: number;
  invoice_number: string | null;
  invoice_date: string;
  status: string;
  paid_at: string | null;
  /** Betaald via Mollie: het geld komt dan later als uitbetaling op de bank */
  mollie_payment_id: string | null;
  credit_for_invoice_id: number | null;
  customer: any;
  base: number;
  vat: number;
  total: number;
  rates: VatRate[];
}

/** Eén kostenpost in het btw-overzicht, met de btw die je terugkrijgt */
export interface VatExpense {
  id: number;
  supplier: string;
  reference: string | null;
  expense_date: string;
  category: string;
  total_excl: number;
  vat_amount: number;
  total: number;
  status: string;
  paid_at: string | null;
  /** Alle btw die als voorbelasting telt, ook de zelf aangegeven; 0 bij eten en drinken */
  deductible: number;
  /** Van de betaalde btw (vat_amount) het deel dat aftrekbaar is */
  paidDeductible: number;
  /** De btw die je zelf aangeeft bij verlegde inkoop, per soort */
  selfAssessed: SelfAssessedVat[];
}

const cents = (amount: number) => Math.round(amount * 100) / 100;

/** Telt de bedragen per tarief en soort bij elkaar op */
function addRates(target: Map<string, VatRate>, rates: VatRate[]) {
  for (const { rate, type, base, vat } of rates) {
    const key = `${type}:${rate}`;
    const current = target.get(key) || { rate, type, base: 0, vat: 0 };
    target.set(key, { rate, type, base: cents(current.base + base), vat: cents(current.vat + vat) });
  }
}

/** Gewone btw eerst, hoogste tarief bovenaan; daarna verlegd, EU en export */
const TYPE_ORDER: SalesVatType[] = ['normal', 'reverse_charge', 'eu', 'export'];
const sortedRates = (rates: Map<string, VatRate>) =>
  [...rates.values()].sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || b.rate - a.rate);

/**
 * Het btw-overzicht over een periode, voor de btw-aangifte: per tarief de
 * omzet exclusief btw en de btw, de voorbelasting uit de kosten, en de
 * facturen en kosten waaruit dat komt.
 *
 * Op factuurdatum, want zo werkt de aangifte (het factuurstelsel). Alleen
 * vastgelegde facturen tellen: verzonden en betaald, met creditfacturen als
 * min-bedragen. Concepten en geannuleerde facturen tellen niet mee. Elke
 * prijstabel wordt op centen afgerond, net als op de factuur zelf.
 */
export async function getVatOverview(tenantId: string, from: string, to: string) {
  const { data: invoices, error } = await supabase
    .from('invoices')
    .select(`id, invoice_number, invoice_date, status, total, paid_at, mollie_payment_id, credit_for_invoice_id, customer:customers(${CUSTOMER_SUMMARY}, btw_number)`)
    .eq('tenant_id', tenantId)
    .in('status', ['sent', 'paid'])
    .gte('invoice_date', from)
    .lte('invoice_date', to)
    .order('invoice_date', { ascending: true })
    .order('invoice_number', { ascending: true });

  if (error) throw error;

  // De prijstabellen van al die facturen, in stukken zodat de vraag niet te lang wordt
  const ratesPerInvoice = new Map<number, Map<string, VatRate>>();
  const ids = (invoices || []).map((invoice: any) => invoice.id);

  for (let i = 0; i < ids.length; i += 200) {
    const { data: blocks, error: blocksError } = await supabase
      .from('invoice_blocks')
      .select('invoice_id, elements:invoice_elements(kind, tax_percentage, discount_percentage, vat_type, items:invoice_items(quantity, price, is_heading))')
      .eq('tenant_id', tenantId)
      .in('invoice_id', ids.slice(i, i + 200));

    if (blocksError) throw blocksError;

    for (const block of (blocks || []) as any[]) {
      const rates = ratesPerInvoice.get(block.invoice_id) || new Map<string, VatRate>();
      for (const element of block.elements || []) {
        if (element.kind !== 'prijstabel') continue;
        const totals = calculateElementTotals(element);
        addRates(rates, [{
          rate: Number(element.tax_percentage) || 0,
          type: (element.vat_type || 'normal') as SalesVatType,
          base: cents(totals.subtotal - totals.discount),
          vat: cents(totals.tax),
        }]);
      }
      ratesPerInvoice.set(block.invoice_id, rates);
    }
  }

  const totalRates = new Map<string, VatRate>();
  const rows: VatInvoice[] = (invoices || []).map((invoice: any) => {
    const rates = sortedRates(ratesPerInvoice.get(invoice.id) || new Map());
    addRates(totalRates, rates);
    const base = cents(rates.reduce((sum, r) => sum + r.base, 0));
    const vat = cents(rates.reduce((sum, r) => sum + r.vat, 0));
    return { ...invoice, base, vat, total: Number(invoice.total) || 0, rates };
  });

  // De kosten in dezelfde periode, op hun datum: de btw daarop is voorbelasting,
  // behalve bij eten en drinken, waar hij niet aftrekbaar is
  const { data: expenses, error: expensesError } = await supabase
    .from('expenses')
    .select('id, supplier, reference, expense_date, category, total_excl, vat_amount, total, status, paid_at, lines:expense_lines(amount_excl, vat_amount, vat_type)')
    .eq('tenant_id', tenantId)
    .gte('expense_date', from)
    .lte('expense_date', to)
    .order('expense_date', { ascending: true });

  if (expensesError) throw expensesError;

  // Verlegde inkoop: geen btw aan de leverancier, die geef je zelf aan (2a, 4b,
  // 4a) en trek je in dezelfde aangifte weer af, als de categorie dat toestaat
  const purchases = new Map<SelfAssessedVat['type'], SelfAssessedVat>();
  const expenseRows: VatExpense[] = (expenses || []).map(({ lines, ...expense }: any) => {
    const deductibleCategory = isVatDeductible(expense.category);
    const selfAssessed = new Map<SelfAssessedVat['type'], SelfAssessedVat>();
    for (const line of lines || []) {
      if (!line.vat_type || line.vat_type === 'normal') continue;
      for (const target of [selfAssessed, purchases]) {
        const current = target.get(line.vat_type) || { type: line.vat_type, base: 0, vat: 0 };
        target.set(line.vat_type, {
          ...current,
          base: cents(current.base + (Number(line.amount_excl) || 0)),
          vat: cents(current.vat + (Number(line.vat_amount) || 0)),
        });
      }
    }
    const selfVat = [...selfAssessed.values()].reduce((sum, s) => sum + s.vat, 0);
    const paidDeductible = deductibleCategory ? Number(expense.vat_amount) || 0 : 0;
    return {
      ...expense,
      total_excl: Number(expense.total_excl) || 0,
      vat_amount: Number(expense.vat_amount) || 0,
      total: Number(expense.total) || 0,
      paidDeductible,
      selfAssessed: [...selfAssessed.values()],
      deductible: cents(paidDeductible + (deductibleCategory ? selfVat : 0)),
    };
  });

  const inputVat = cents(expenseRows.reduce((sum, e) => sum + e.deductible, 0));

  return {
    rates: sortedRates(totalRates),
    purchases: [...purchases.values()],
    invoices: rows,
    expenses: expenseRows,
    inputVat,
  };
}

// Expenses
export async function getExpenses(tenantId: string) {
  const { data, error } = await supabase
    .from('expenses')
    .select('*')
    .eq('tenant_id', tenantId)
    // Nieuwste bovenaan
    .order('expense_date', { ascending: false })
    .order('created_at', { ascending: false });

  if (error) throw error;
  return data as Expense[];
}

export async function getExpense(id: string | number, tenantId: string) {
  const { data, error } = await supabase
    .from('expenses')
    .select('*, lines:expense_lines(id, description, amount_excl, vat_rate, vat_amount, vat_type, position)')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (error) throw error;
  if (!data) throw new Error('Kostenpost niet gevonden');

  const expense = data as any;
  return { ...expense, lines: [...(expense.lines || [])].sort(byPosition) } as Expense;
}

/**
 * De bedragen van een kostenpost: de som van zijn regels, op centen. Alleen
 * gewone btw betaal je de leverancier; verlegde btw geef je zelf aan en zit
 * dus niet in het totaal of in vat_amount.
 */
function expenseTotals(lines: ExpenseLine[]) {
  const total_excl = cents(lines.reduce((sum, line) => sum + (Number(line.amount_excl) || 0), 0));
  const vat_amount = cents(
    lines.filter(line => !line.vat_type || line.vat_type === 'normal').reduce((sum, line) => sum + (Number(line.vat_amount) || 0), 0)
  );
  return { total_excl, vat_amount, total: cents(total_excl + vat_amount) };
}

/** Vervangt de regels van een kostenpost in zijn geheel */
async function saveExpenseLines(expenseId: number | string, tenantId: string, lines: ExpenseLine[]) {
  const { error: deleteError } = await supabase.from('expense_lines').delete().eq('expense_id', expenseId).eq('tenant_id', tenantId);
  if (deleteError) throw deleteError;
  if (lines.length === 0) return;

  const { error } = await supabase.from('expense_lines').insert(
    lines.map((line, position) => ({
      tenant_id: tenantId,
      expense_id: expenseId,
      description: line.description || '',
      amount_excl: cents(Number(line.amount_excl) || 0),
      vat_rate: Number(line.vat_rate) || 0,
      vat_amount: cents(Number(line.vat_amount) || 0),
      vat_type: line.vat_type || 'normal',
      position,
    }))
  );
  if (error) throw error;
}

/** De velden van een kostenpost die iemand zelf invult */
type ExpenseInput = Pick<Expense, 'supplier' | 'reference' | 'expense_date' | 'due_date' | 'description' | 'category' | 'status' | 'paid_at' | 'project_id'>;

/**
 * Een nieuwe kostenpost, met het bonnetje of de inkoopfactuur erbij als die
 * er is. De bedragen komen uit de regels, zodat ze altijd kloppen.
 */
export async function createExpense(tenantId: string, fields: ExpenseInput, lines: ExpenseLine[], file?: IncomingFile | null) {
  await checkReferences(tenantId, fields);
  const stored = file ? await uploadDocument(tenantId, 'expenses', file) : null;

  const { data, error } = await supabase
    .from('expenses')
    .insert({
      ...fields,
      ...expenseTotals(lines),
      tenant_id: tenantId,
      file_path: stored?.path ?? null,
      file_name: stored?.name ?? null,
      file_type: stored?.type ?? null,
      updated_at: now(),
    })
    .select()
    .single();

  if (error) {
    await removeDocument(tenantId, stored?.path);
    throw error;
  }

  await saveExpenseLines(data.id, tenantId, lines);
  return data as Expense;
}

/**
 * Een kostenpost bijwerken. Een nieuw bestand vervangt het oude; file null
 * haalt het weg, en zonder file blijft het zoals het was.
 */
export async function updateExpense(
  id: string | number,
  tenantId: string,
  fields: Partial<ExpenseInput>,
  lines?: ExpenseLine[],
  file?: IncomingFile | null
) {
  await checkReferences(tenantId, fields);
  const current = await getExpense(id, tenantId);
  const updates: Record<string, unknown> = { ...fields, updated_at: now() };

  if (lines) Object.assign(updates, expenseTotals(lines));

  let stored: { path: string; name: string; type: string } | null = null;
  if (file) {
    stored = await uploadDocument(tenantId, 'expenses', file);
    Object.assign(updates, { file_path: stored.path, file_name: stored.name, file_type: stored.type });
  } else if (file === null) {
    Object.assign(updates, { file_path: null, file_name: null, file_type: null });
  }

  const { data, error } = await supabase
    .from('expenses')
    .update(updates)
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select()
    .single();

  if (error) {
    await removeDocument(tenantId, stored?.path);
    throw error;
  }

  if (lines) await saveExpenseLines(id, tenantId, lines);
  // Het oude bestand pas weg als het nieuwe er staat
  if (file !== undefined && current.file_path) await removeDocument(tenantId, current.file_path);

  return data as Expense;
}

export async function deleteExpense(id: string | number, tenantId: string) {
  const current = await getExpense(id, tenantId);

  const { error } = await supabase.from('expenses').delete().eq('id', id).eq('tenant_id', tenantId);
  if (error) throw error;

  await removeDocument(tenantId, current.file_path);
  return { success: true };
}

// Notes
export async function getNotes(tenantId: string, customerId?: number) {
  let query = supabase
    .from('notes')
    .select(`
      *,
      customer:customers(${CUSTOMER_SUMMARY})
    `)
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false });

  if (customerId) {
    query = query.eq('customer_id', customerId);
  }

  const { data, error } = await query;

  if (error) throw error;
  return data;
}

export async function getNote(id: string | number, tenantId: string) {
  const { data, error } = await supabase
    .from('notes')
    .select(`
      *,
      customer:customers(${CUSTOMER_SUMMARY})
    `)
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .single();

  if (error) throw error;
  return data;
}

export async function createNote(note: Omit<Note, 'id' | 'created_at' | 'updated_at'>) {
  await checkReferences(note.tenant_id, note);
  const { data, error } = await supabase
    .from('notes')
    .insert({ ...note, updated_at: now() })
    .select()
    .single();

  if (error) throw error;
  return data as Note;
}

export async function updateNote(id: string | number, tenantId: string, updates: Partial<Note>) {
  await checkReferences(tenantId, updates);
  const { data, error } = await supabase
    .from('notes')
    .update({ ...updates, updated_at: now() })
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select()
    .single();

  if (error) throw error;
  return data as Note;
}

export async function deleteNote(id: string | number, tenantId: string) {
  const { error } = await supabase
    .from('notes')
    .delete()
    .eq('id', id)
    .eq('tenant_id', tenantId);

  if (error) throw error;
  return { success: true };
}

// ============================================================
// Producten: vaste posten met prijs en eenheid, om in een prijstabel te kiezen
// ============================================================

export type ProductInput = Pick<Product, 'name' | 'unit' | 'price'>;

/** Een product zoals hij binnenkomt: een naam is verplicht, de prijs een getal */
export function validateProduct(body: any): ProductInput | string {
  const name = String(body?.name || '').trim();
  if (!name) return 'Geef het product een naam';
  const price = Number(body?.price);
  if (!Number.isFinite(price) || price < 0) return 'Vul een geldige prijs in';
  const unit = String(body?.unit || '').trim() || null;
  return { name: name.slice(0, 200), unit, price: Math.round(price * 100) / 100 };
}

export async function getProducts(tenantId: string) {
  const { data, error } = await supabase.from('products').select('*').eq('tenant_id', tenantId).order('name');
  if (error) throw error;
  return data as Product[];
}

export async function createProduct(tenantId: string, product: ProductInput) {
  const { data, error } = await supabase
    .from('products')
    .insert({ ...product, tenant_id: tenantId })
    .select()
    .single();
  if (error) throw error;
  return data as Product;
}

export async function updateProduct(id: string | number, tenantId: string, product: ProductInput) {
  const { data, error } = await supabase
    .from('products')
    .update(product)
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select()
    .single();
  if (error) throw error;
  return data as Product;
}

export async function deleteProduct(id: string | number, tenantId: string) {
  const { error } = await supabase.from('products').delete().eq('id', id).eq('tenant_id', tenantId);
  if (error) throw error;
}

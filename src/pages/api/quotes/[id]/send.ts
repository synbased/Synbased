import { NextApiRequest, NextApiResponse } from 'next';
import { getServerSession } from 'next-auth/next';
import { authOptions } from '../../auth/[...nextauth]';
import { getQuote, getTenant, updateQuote } from '@/lib/db';
import { buildQuoteEmailHtml, buildQuoteEmailSubject, quoteEmailIntro, quoteLink } from '@/lib/email';
import { MailAuthError, getMailAccount, openMailbox } from '@/lib/mail';
import { waitUntil } from '@vercel/functions';
import { prepareQuotePdf, requestOrigin } from '@/lib/pdf';

// Het maken van de PDF loopt na het antwoord nog even door
export const config = {
  maxDuration: 60,
};

/**
 * Een offerte naar de klant mailen: dezelfde mail met logo, eigen tekst en
 * de knop om te bekijken en te ondertekenen.
 *
 * De mail gaat via de Gmail of Outlook die de gebruiker bij Plug-ins heeft
 * gekoppeld: vanaf zijn eigen adres, en hij staat ook in zijn Verzonden. Een
 * antwoord van de klant komt gewoon in zijn Inbox. Zonder koppeling kan er
 * niet verstuurd worden; het scherm laat de knop dan ook niet zien.
 *
 * GET geeft de mail zoals hij zou gaan (aan wie, onderwerp en tekst), zodat de
 * gebruiker hem voor deze ene offerte kan aanpassen. POST verstuurt hem, met
 * { subject, intro } als die aangepast zijn.
 */

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const session = await getServerSession(req, res, authOptions);

  if (!session) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const tenantId = (session.user as any).tenantId;
  const userId = (session.user as any).id;
  const { id } = req.query;

  if (typeof id !== 'string') {
    return res.status(400).json({ error: 'Invalid ID' });
  }

  try {
    const quote = await getQuote(id, tenantId);
    const tenant = await getTenant(tenantId);
    const customer = quote.customer;

    if (!customer?.email) {
      return res
        .status(400)
        .json({ error: 'Deze klant heeft geen e-mailadres. Vul dat eerst in bij de klantgegevens.' });
    }

    if (!quote.public_token) {
      return res.status(500).json({ error: 'Deze offerte heeft geen sleutel. Draai MIGRATION.sql in de Supabase SQL-editor.' });
    }

    if (req.method === 'GET') {
      return res.status(200).json({
        to: customer.email,
        subject: buildQuoteEmailSubject(tenant, quote, customer),
        intro: quoteEmailIntro(tenant, customer),
      });
    }

    const subject = String(req.body?.subject || '').trim() || buildQuoteEmailSubject(tenant, quote, customer);
    const intro = typeof req.body?.intro === 'string' ? req.body.intro : null;
    const html = buildQuoteEmailHtml({ tenant, customer, quote, token: quote.public_token, intro });

    const mailAccount = await getMailAccount(userId);
    if (!mailAccount) {
      return res.status(400).json({
        error: 'Koppel eerst je Gmail of Outlook bij Instellingen > Plug-ins; offertes gaan vanuit je eigen mailbox.',
      });
    }

    try {
      const mailbox = await openMailbox(userId);
      await mailbox.provider.compose(mailbox.accessToken, [customer.email], subject, html, mailbox.email);
    } catch (error) {
      if (error instanceof MailAuthError) {
        return res.status(409).json({
          error: 'De koppeling met je mailbox is verlopen. Zet hem bij Instellingen > Plug-ins opnieuw aan en verstuur de offerte nog eens.',
        });
      }
      throw error;
    }
    const via = mailAccount.provider;

    // Een offerte die al goedgekeurd of afgewezen is blijft staan waar hij staat
    const status = quote.status === 'draft' ? 'sent' : quote.status;

    // Wie hem verstuurde: een herinnering gaat later vanuit dezelfde mailbox.
    // Opnieuw versturen begint ook de herinnering opnieuw
    await updateQuote(id, tenantId, {
      status,
      sent_at: new Date().toISOString(),
      sent_by: userId,
      reminder_sent_at: null,
    } as any);

    // De PDF alvast maken, voor als de klant op Downloaden klikt
    waitUntil(prepareQuotePdf(quote.public_token, requestOrigin(req)));

    return res.status(200).json({
      success: true,
      sentTo: customer.email,
      via,
      link: quoteLink(quote.public_token),
    });
  } catch (error: any) {
    console.error('API error:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
}

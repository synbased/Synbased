import { NextApiRequest, NextApiResponse } from 'next';
import { getQuoteByToken } from '@/lib/db';
import { renderPdf, requestOrigin } from '@/lib/pdf';

// Een browser starten en een document opmaken duurt langer dan de standaardgrens
export const config = {
  maxDuration: 60,
};

/**
 * De offerte als PDF voor de klant, ongetekend of getekend, bijvoorbeeld om
 * door te sturen naar zijn verzekering voordat hij tekent. Net als de pagina
 * zelf alleen met de sleutel uit de mail; er is geen sessie.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const { token } = req.query;
  if (typeof token !== 'string') return res.status(400).json({ error: 'Ongeldige link' });

  try {
    const result = await getQuoteByToken(token);
    if (!result) return res.status(404).json({ error: 'Deze offerte bestaat niet of de link is verlopen' });

    // De pagina van de klant zelf; bij afdrukken vallen de knoppen weg, en met
    // ?pdf=1 telt hij niet als "geopend door de klant"
    const pdf = await renderPdf({ url: `${requestOrigin(req)}/public/quotes/${token}?pdf=1` });

    const { quote } = result;
    const naam = `Offerte ${quote.quote_number || ''}${quote.signed_at ? ' (getekend)' : ''}.pdf`.replace(/\s+/g, ' ');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${naam.replace(/"/g, '')}"`);
    res.setHeader('Content-Length', pdf.length);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res.status(200).send(pdf);
  } catch (error: any) {
    console.error('PDF voor de klant mislukt:', error);
    return res.status(500).json({ error: 'De PDF kon niet gemaakt worden. Probeer het opnieuw.' });
  }
}

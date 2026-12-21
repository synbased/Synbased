import { NextApiRequest, NextApiResponse } from 'next';
import { getServerSession } from 'next-auth/next';
import { authOptions } from '../../auth/[...nextauth]';
import { getQuote, getQuoteByToken } from '@/lib/db';
import { quotePdf, requestOrigin } from '@/lib/pdf';

// Een browser starten en een document opmaken duurt langer dan de standaardgrens
export const config = {
  maxDuration: 60,
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const session = await getServerSession(req, res, authOptions);

  if (!session) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const tenantId = (session.user as any).tenantId;
  const { id } = req.query;

  if (typeof id !== 'string') {
    return res.status(400).json({ error: 'Invalid ID' });
  }

  try {
    // Ophalen om te controleren dat de offerte van deze aannemer is, en om
    // het nummer te kennen voor de bestandsnaam
    const quote = await getQuote(id, tenantId);

    // Dezelfde PDF als die van de klant, en dus ook dezelfde bewaarde: is hij
    // al gemaakt bij versturen, tekenen of een eerdere download, dan is hij er meteen
    const found = await getQuoteByToken(quote.public_token);
    if (!found) throw new Error('Offerte niet gevonden');
    const pdf = await quotePdf(found, quote.public_token, requestOrigin(req));

    const naam = `Offerte ${quote.quote_number || id}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${naam.replace(/"/g, '')}"`);
    res.setHeader('Content-Length', pdf.length);
    return res.status(200).send(pdf);
  } catch (error: any) {
    console.error('PDF maken mislukt:', error);
    return res.status(500).json({ error: error.message || 'De PDF kon niet gemaakt worden' });
  }
}

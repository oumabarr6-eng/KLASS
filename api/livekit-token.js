// KLASS — /api/livekit-token
// Fonction serverless Vercel : délivre un token d'accès LiveKit pour
// rejoindre une salle vidéo (appel 1 à 1 ou groupe, max 10-25 participants).
// Le client (app.js) appelle cette route puis se connecte à LiveKit avec
// le token reçu ; il lit l'URL LiveKit depuis /api/config (ou ici, champ
// `url` de la réponse).
//
// SÉCURITÉ : la clé secrète LiveKit (LIVEKIT_API_SECRET) ne sort JAMAIS
// d'ici — elle sert uniquement à signer le token côté serveur, n'est
// jamais renvoyée au client et n'est jamais écrite dans les logs.
// L'app n'ayant pas d'authentification par design, cette route ne vérifie
// pas l'identité du demandeur : n'importe qui connaissant l'URL peut
// obtenir un token pour n'importe quelle salle. C'est assumé pour cette
// phase ; à durcir (vérifier room/identity contre Supabase) si une
// authentification est ajoutée un jour.

const { AccessToken } = require('livekit-server-sdk');

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  // Vercel parse déjà le JSON, mais on accepte aussi un corps brut (chaîne).
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      res.status(400).json({ error: 'Corps JSON invalide.' });
      return;
    }
  }
  if (!body || typeof body !== 'object') {
    res.status(400).json({ error: 'Corps JSON invalide.' });
    return;
  }

  const room = typeof body.room === 'string' ? body.room.trim() : '';
  const identity = typeof body.identity === 'string' ? body.identity.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';

  if (!room) {
    res.status(400).json({ error: 'Champ "room" manquant ou vide.' });
    return;
  }
  if (!identity) {
    res.status(400).json({ error: 'Champ "identity" manquant ou vide.' });
    return;
  }

  const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = process.env;
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    // Message volontairement vague : ne révèle pas quelle variable manque.
    res.status(500).json({ error: 'LiveKit non configuré sur le serveur.' });
    return;
  }

  try {
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity,
      name: name || identity,
      ttl: '6h',
    });
    at.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
    });
    const token = await at.toJwt();

    res.status(200).json({ token, url: LIVEKIT_URL });
  } catch (err) {
    // Ne jamais logger err si le SDK y incluait la clé (il ne le fait pas,
    // mais on reste prudent : message générique seulement).
    res.status(500).json({ error: 'Impossible de générer le token LiveKit.' });
  }
};

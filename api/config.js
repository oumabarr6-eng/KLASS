// KLASS — /api/config
// Fonction serverless Vercel : expose à l'app (index.html) la configuration
// publique nécessaire pour se connecter à Supabase (et plus tard à LiveKit).
// Ne renvoie JAMAIS de secret : ni LIVEKIT_API_KEY, ni LIVEKIT_API_SECRET.
// Les valeurs sont lues depuis les variables d'environnement Vercel ;
// si une variable est absente, la clé vaut null (l'app doit gérer ce cas).
// GET uniquement, sans mise en cache.

module.exports = (req, res) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.setHeader('Content-Type', 'application/json');
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    SUPABASE_URL: process.env.SUPABASE_URL || null,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY || null,
    LIVEKIT_URL: process.env.LIVEKIT_URL || null,
  });
};

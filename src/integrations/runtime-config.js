import { decryptSecret, encryptSecret } from '../security.js';

const ENV_FIELDS = {
  mercadopago: [
    'MERCADOPAGO_ACCESS_TOKEN',
    'MERCADOPAGO_WEBHOOK_SECRET',
    'MERCADOPAGO_NOTIFICATION_URL',
    'MERCADOPAGO_PAYER_EMAIL'
  ],
  whatsapp: [
    'WHATSAPP_ACCESS_TOKEN',
    'WHATSAPP_PHONE_NUMBER_ID',
    'WHATSAPP_BUSINESS_ACCOUNT_ID',
    'WHATSAPP_VERIFY_TOKEN',
    'META_APP_SECRET',
    'WHATSAPP_GRAPH_VERSION'
  ],
  bitpanel: [
    'BITPANEL_USERNAME',
    'BITPANEL_PASSWORD',
    'BITPANEL_BASE_URL',
    'BITPANEL_LOGIN_URL',
    'BITPANEL_PLAN_LABEL',
    'BITPANEL_TV_PACKAGE',
    'BITPANEL_DEFAULT_CONNECTIONS',
    'BITPANEL_STORAGE_STATE'
  ],
  instagram: [
    'INSTAGRAM_ACCOUNT_ID', 'INSTAGRAM_ACCESS_TOKEN', 'INSTAGRAM_GRAPH_VERSION',
    'INSTAGRAM_LOGIN_TYPE', 'INSTAGRAM_MEDIA_ALLOWED_HOSTS'
  ],
  openai: [
    'OPENAI_API_KEY',
    'OPENAI_MODEL',
    'OPENAI_TRANSCRIBE_MODEL'
  ]
};

export const integrationProviders = Object.keys(ENV_FIELDS);

export async function saveIntegrationCredentials(db, baseConfig, provider, values, userId) {
  const allowed = ENV_FIELDS[provider];
  if (!allowed) throw new Error('Integração desconhecida.');
  const existing = await readStored(db, baseConfig, provider);
  const clean = { ...existing };
  for (const field of allowed) {
    if (values[field] === undefined || values[field] === '') continue;
    clean[field] = String(values[field]).trim();
  }
  const encrypted = encryptSecret(JSON.stringify(clean), baseConfig.COOKIE_SECRET);
  await db.query(
    `INSERT INTO integration_credentials (provider, encrypted_value, updated_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (provider) DO UPDATE
       SET encrypted_value = EXCLUDED.encrypted_value,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
    [provider, encrypted, userId]
  );
}

async function readStored(db, baseConfig, provider) {
  const result = await db.query(
    'SELECT encrypted_value FROM integration_credentials WHERE provider = $1',
    [provider]
  );
  if (!result.rows[0]) return {};
  return JSON.parse(decryptSecret(result.rows[0].encrypted_value, baseConfig.COOKIE_SECRET));
}

export async function getRuntimeConfig(db, baseConfig) {
  const stored = await Promise.all(
    integrationProviders.map((provider) => readStored(db, baseConfig, provider))
  );
  return Object.assign({}, baseConfig, ...stored);
}

export async function saveBitPanelStorageState(db, baseConfig, storageState, userId = null) {
  const parsed = typeof storageState === 'string' ? JSON.parse(storageState) : storageState;
  if (!parsed || !Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) {
    throw new Error('Arquivo de sessão inválido. Gere-o com o assistente do Gate One.');
  }
  const serialized = JSON.stringify(parsed);
  if (serialized.length > 2_000_000) throw new Error('Arquivo de sessão maior que o permitido.');
  await saveIntegrationCredentials(
    db,
    baseConfig,
    'bitpanel',
    { BITPANEL_STORAGE_STATE: serialized },
    userId
  );
}

export async function credentialStatus(db, baseConfig) {
  const runtime = await getRuntimeConfig(db, baseConfig);
  return {
    runtime,
    configured: {
      mercadopago: Boolean(
        runtime.MERCADOPAGO_ACCESS_TOKEN && runtime.MERCADOPAGO_WEBHOOK_SECRET
      ),
      whatsapp: Boolean(
        runtime.WHATSAPP_ACCESS_TOKEN &&
          runtime.WHATSAPP_PHONE_NUMBER_ID &&
          runtime.WHATSAPP_VERIFY_TOKEN &&
          runtime.META_APP_SECRET
      ),
      bitpanel: Boolean(
        runtime.BITPANEL_STORAGE_STATE ||
        (runtime.BITPANEL_USERNAME && runtime.BITPANEL_PASSWORD)
      ),
      bitpanelSession: Boolean(runtime.BITPANEL_STORAGE_STATE),
      instagram: Boolean(runtime.INSTAGRAM_ACCOUNT_ID && runtime.INSTAGRAM_ACCESS_TOKEN),
      openai: Boolean(runtime.OPENAI_API_KEY && runtime.OPENAI_MODEL)
    }
  };
}

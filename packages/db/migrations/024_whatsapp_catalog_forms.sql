-- 024: catálogo de Meta y formulario de cotización por número de WhatsApp.
--
-- - wa_catalog_id: catálogo de Meta (Commerce Manager) conectado al número. Los productos se
--   identifican ahí por su código (products.sku).
-- - wa_catalog_cart: el bot muestra los productos con el catálogo de Meta (con carrito) en vez
--   del carrusel de fotos.
-- - wa_quote_flow_id: formulario de cotización (Flow) creado en Meta; wa_quote_flow_status:
--   'published' o 'draft' (Meta encontró errores); wa_quote_flow_errors: esos errores.

ALTER TABLE channel_accounts
  ADD COLUMN wa_catalog_id text CHECK (wa_catalog_id ~ '^[0-9]{1,30}$'),
  ADD COLUMN wa_catalog_cart boolean NOT NULL DEFAULT false,
  ADD COLUMN wa_quote_flow_id text CHECK (wa_quote_flow_id ~ '^[0-9]{1,30}$'),
  ADD COLUMN wa_quote_flow_status text CHECK (wa_quote_flow_status IN ('published', 'draft')),
  ADD COLUMN wa_quote_flow_errors text[] NOT NULL DEFAULT '{}',
  ADD COLUMN wa_quote_flow_at timestamptz;
GRANT UPDATE (wa_catalog_id, wa_catalog_cart, wa_quote_flow_id, wa_quote_flow_status, wa_quote_flow_errors, wa_quote_flow_at) ON channel_accounts TO zenith_app;


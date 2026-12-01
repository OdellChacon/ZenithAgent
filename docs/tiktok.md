# TikTok

El bot atiende los mensajes directos de la cuenta de TikTok del negocio por la **Business Messaging
API** de TikTok for Business (v1.3). El código está completo y probado con el simulador; para usarlo
con la cuenta real faltan los trámites de abajo, que dependen de TikTok y de Mora Mora.

Datos tomados de la documentación oficial de TikTok (business-api.tiktok.com/portal/docs, leída el
01/12/2026). Lo que no se pudo confirmar va marcado **[por confirmar]**.

## Qué hace

- Recibe los mensajes (texto, fotos, videos, publicaciones compartidas, reacciones) y el bot contesta
  con el catálogo, fotos de los productos y preguntas con botones.
- Marca los mensajes como vistos y muestra "escribiendo…" mientras prepara la respuesta.
- Guarda el "visto" del cliente y de dónde llegó (anuncio de clic para enviar mensaje o enlace
  TikTok.me con referencia): se ve en la conversación y en la sección TikTok del panel.
- Si alguien contesta desde la app de TikTok, el bot se calla en ese chat.
- Renueva solo el acceso cada día (el token dura un día; el de renovación, un año).
- Comentarios con intención de compra (Comment-to-Message): se reciben y se pueden contestar por
  mensaje directo, pero TikTok solo lo permite en EE. UU., Vietnam, Indonesia y Tailandia.

## Reglas de TikTok (el sistema las cumple solo)

| Regla | Cómo se cumple |
|---|---|
| Solo se le escribe a quien escribió primero | El panel y el bot solo contestan conversaciones abiertas por el cliente. |
| Hasta 10 mensajes en las 48 h siguientes a cada mensaje del cliente | El bot contesta en un solo mensaje, manda hasta 3 fotos sin pie y el envío número 11 queda frenado ("ventana"). |
| Un mensaje no lleva texto y foto juntos | La foto y su texto salen como dos mensajes. |
| Fotos JPG o PNG de hasta 3 MB; no PDF, video ni audio | Los catálogos PDF y los archivos del asesor no se mandan por TikTok (el panel lo avisa). |
| Preguntas con botones: título de 40 caracteres, 1 a 3 botones de 20 | Si la pregunta es más larga, va como texto y la tarjeta dice "Elige una opción". |
| Clientes del EEE, Suiza y Reino Unido: TikTok no manda el contenido | Se registra el aviso y se ignora. |

## Trámites pendientes

| # | Trámite | Detalle |
|---|---|---|
| T1 | Cuenta de **TikTok for Business** y **app de desarrollador** | En business-api.tiktok.com: registrarse como desarrollador y crear la app con el permiso "TikTok Accounts" y "Business Messaging". Subir el logo de la app (si falta, la autorización da error). |
| T2 | **Acceso a Business Messaging API** | TikTok pide revisiones de seguridad y privacidad de los datos antes de dar acceso. Está en beta abierta en APAC, LATAM (incluye Venezuela), METAP y Norteamérica **[por confirmar que aplique a la cuenta de Mora Mora]**. |
| T3 | **Cuenta de TikTok del negocio** | Tiene que ser una cuenta con acceso avanzado o una cuenta de empresa verificada, con un dueño mayor de 18 años. En la app de TikTok: aceptar mensajes directos de todos (si no, cada mensaje nuevo hay que aceptarlo a mano). |
| T4 | **Redirect URL** | En la app de TikTok: `https://<DOMAIN>/tiktok/conectar`. Copiar la "TikTok account holder authorization URL" de la app en `TIKTOK_AUTH_URL` y la redirect en `TIKTOK_REDIRECT_URI`; App ID y Secret en `TIKTOK_APP_ID` y `TIKTOK_APP_SECRET`. |
| T5 | **Webhook** | Registrar una vez la URL `https://<DOMAIN>/webhooks/tiktok` con `POST /open_api/v1.3/business/webhook/update/` (app_id, secret, `event_type: DIRECT_MESSAGE`, callback_url). Los avisos llegan firmados en la cabecera `TikTok-Signature`; el gateway los rechaza si la firma no coincide o tiene más de 5 minutos. |
| T6 | **Conectar la cuenta** | En el panel → TikTok → **Conectar con TikTok**, con la cuenta del negocio, aceptando los permisos de mensajes (`message.list.read`, `message.list.send`, `message.list.manage`). |
| T7 | **Prueba con la cuenta real** | Ver la sección TikTok de [prueba-numero-real.md](prueba-numero-real.md). |

## Por confirmar con la cuenta real

- Que el `conversation_id` de un cliente se mantenga igual entre conversaciones (el sistema lo usa
  como identificador para contestarle; si cambia, igual lo reconoce por su `unique_identifier`).
- El nombre visible de la cuenta del negocio (hoy queda "Cuenta de TikTok"; el endpoint de perfil
  no se pudo leer).
- Los límites de velocidad de la API (la documentación los menciona pero no se pudieron leer):
  si TikTok responde 40100 ("demasiadas solicitudes"), el envío se reintenta solo.

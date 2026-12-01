# Trámites para poner WhatsApp en producción

Lista de lo que falta fuera del código para que el bot atienda a clientes reales de Inversiones
Mora Mora por WhatsApp, Messenger e Instagram. Revisada el 24/11/2026 con la documentación de Meta
de esa fecha; ampliada el 27/11/2026 con Messenger, Instagram y el vencimiento del token, y el
28/11/2026 con el cambio de quién es Tech Provider (ver "Quién es el dueño de la app"); el
29/11/2026, servidor y dominio de Mora Mora, Gemini y las páginas de privacidad.

Marcas: **[confirmado]** lo dice la documentación de Meta o Google que revisamos; **[por confirmar]**
es lo que hay que verificar al hacer el trámite.

## Quién es el dueño de la app

GrupoZenith todavía no está registrada ante ningún ente del gobierno, así que no puede pasar la
verificación de negocio de Meta, que pide documentos legales de la empresa. Por eso **la app de
Meta y la verificación son de Inversiones Mora Mora**: se creó un portafolio comercial de Mora
Mora aparte y en él la app. Mora Mora queda como **Tech Provider** de sí misma y GrupoZenith
trabaja la app como desarrolladora (con rol en la app, sin ser dueña).

Qué implica:

- La verificación, la revisión de la app y la cuenta de pago las hace o las aprueba alguien de
  Mora Mora con acceso de administrador a ese portafolio. GrupoZenith prepara todo y acompaña.
- Las credenciales de la app (`META_APP_ID`, `META_APP_SECRET`) son de Mora Mora; van solo en su
  servidor.
- Para coexistencia (el número sigue en la app WhatsApp Business del teléfono) hace falta ser Tech
  Provider o Solution Partner **[confirmado]**: sin la verificación de Mora Mora no hay
  coexistencia. **Plan B** si la verificación no sale: registrar los números como desarrollador
  directo, sin coexistencia (el número deja de usarse en la app del teléfono y se atiende solo
  desde el panel).
- Cuando GrupoZenith esté registrada y quiera atender a otros negocios, necesitará su propio
  portafolio verificado y su propia app como Tech Provider; esta app queda para Mora Mora.

## Orden recomendado

1. Esperar la confirmación de la verificación de Mora Mora antes de avanzar como Tech Provider
   (A1). Es lo que más tarda y no depende de nosotros.
2. En paralelo, montar el servidor (B) y pedirle a Mora Mora sus datos (C2, C5–C7, C9): con el
   dominio arriba ya se pueden configurar los webhooks y el registro insertado (A2–A3).
3. Con la verificación lista: revisión de la app (A4) y publicarla (A5).
4. Mora Mora conecta sus números desde el panel (C3–C4).
5. Prueba final con un número real (D).

## A. Mora Mora en Meta (Tech Provider)

| # | Trámite | Detalle | Estado |
|---|---|---|---|
| A1 | Portafolio comercial de **Mora Mora** para la app y **verificación del negocio** | Portafolio creado aparte para la app. La verificación se pide desde business.facebook.com → Configuración → Centro de seguridad, con los documentos legales de Mora Mora (RIF, acta constitutiva: **[por confirmar cuáles acepta Meta para Venezuela]**), su sitio web y un teléfono o correo del dominio. Agregar a la gente de GrupoZenith al portafolio con el acceso mínimo que haga falta. | En curso: portafolio creado, esperando la confirmación |
| A2 | **App de Meta** tipo Business con los productos WhatsApp, Messenger e Instagram | Creada en el portafolio de Mora Mora; falta agregarle los productos y los webhooks, que necesitan el dominio con https (B1). En developers.facebook.com. Cada producto lleva su webhook con la URL https del gateway y el mismo token de verificación (`META_WEBHOOK_VERIFY_TOKEN`): WhatsApp en `/webhooks/meta/whatsapp` con los campos `messages`, `smb_message_echoes`, `history`, `smb_app_state_sync`, `account_update`, `message_template_status_update` (estado de las plantillas) y `phone_number_quality_update` (límite de conversaciones por día) **[confirmado]** y `flows` (Meta pide suscribirlo junto con `messages` para los formularios; las respuestas llegan por `messages`) **[confirmado]**; Messenger en `/webhooks/meta/messenger` con `messages`, `message_echoes`, `message_edits`, `message_deliveries`, `message_reads` ("visto"), `message_reactions`, `messaging_postbacks`, `messaging_referrals` (de dónde llega el cliente) y `feed` (comentarios de la página); Instagram en `/webhooks/meta/instagram` con `messages`, `message_reactions`, `messaging_postbacks`, `messaging_seen` ("visto"), `messaging_referral` y `comments` **[confirmado]**. Al conectar la página desde el panel, el sistema la suscribe solo a los campos de Messenger. Meta valida cada URL con un GET a esa misma ruta, y el gateway lo responde. Anotar `META_APP_ID` y `META_APP_SECRET` en el servidor de Mora Mora. | En curso: app creada |
| A2b | **Nombres de usuario de WhatsApp** | Desde 2026 un cliente puede escribir con nombre de usuario sin mostrar su número; Meta manda siempre su id de usuario (`from_user_id`, ej. `US.1349…`) **[confirmado]**. El sistema ya lo atiende: lo reconoce por ese id y le responde con el campo `recipient` (Meta permite enviar a ese id desde julio de 2026) **[confirmado]**. No hay que configurar nada; se prueba en D1 (W14c). | Listo en el código |
| A2c | **Crear plantillas desde el panel** | Necesita `META_APP_ID` en el servidor para subir la foto de ejemplo con la subida reanudable de Meta. El formato exacto de esa subida **[por confirmar]** (la página de Meta no se pudo leer); se prueba en D1 (W14b). Las plantillas de solo texto no dependen de esto. | Listo en el código |
| A2d | **Formulario de cotización (WhatsApp Flows)** | Se crea y publica desde el panel (WhatsApp → Formulario de cotización → "Crear el formulario"); usa el permiso `whatsapp_business_management` que ya pide la app. Formato del formulario: Flow JSON 7.3, sin servidor propio (documentación de Meta revisada el 01/12/2026). Si Meta encuentra errores, queda en borrador y el panel los muestra. Se prueba en D1 (W16). | Listo en el código |
| A2e | **Catálogo de Meta con carrito** | Opcional. Crear el catálogo en el Administrador de comercio de Meta y conectarlo al número (WhatsApp Manager → Catálogo). Cada producto va con su código como id o, si no tiene código, con su número del catálogo de la tienda (hoy los productos de la tienda no traen código). Copiar el id del catálogo en el panel (WhatsApp → Catálogo con carrito) y activar el carrito. Si un producto no está en el catálogo de Meta, el bot muestra el carrusel de fotos. Cómo mantener el catálogo de Meta al día con la tienda **[por definir con Mora Mora]**. Se prueba en D1 (W17). | Listo en el código |
| A3 | **Facebook Login for Business**: configuración de registro insertado | Crear una configuración con la variante "WhatsApp Embedded Signup" y copiar su id en `META_ES_CONFIG_ID` **[confirmado]**. Elegir el token de integración de negocio que **no vence** (es el valor por defecto según Meta), no la plantilla de 60 días: con 60 días habría que volver a conectar cada número antes de esa fecha. Si igual se usa, el sistema guarda la fecha y avisa una semana antes. En la configuración de OAuth, activar el inicio de sesión con el SDK de JavaScript y agregar el dominio https del panel a los dominios permitidos y a las URI de redirección **[confirmado]**. | Pendiente |
| A4 | **Revisión de la app** (App Review) | Pedir acceso avanzado a `whatsapp_business_management` y `whatsapp_business_messaging` **[confirmado]**. Para Messenger e Instagram, los permisos de mensajería de páginas e Instagram (`pages_messaging`, `pages_manage_metadata`, `instagram_manage_messages`), los de comentarios (`pages_read_engagement`, `pages_manage_engagement`, `instagram_manage_comments`) **[por confirmar la lista exacta al hacer la revisión]**, y probar que la etiqueta `HUMAN_AGENT` (respuestas de una persona entre 24 h y 7 días) esté habilitada para la app. Hay que grabar 2 videos (la conexión de un número con el botón del panel y el envío de un mensaje); para grabarlos sirve un número de prueba. Para publicar la app, Meta pide la URL de una política de privacidad y una forma de borrar los datos **[por confirmar el detalle]**. Ya están redactadas y las sirve el panel: `https://<DOMAIN>/privacidad.html` y `https://<DOMAIN>/borrar-datos.html` (en la app, la segunda va como "URL de instrucciones para eliminar datos"). Antes de publicarlas, Mora Mora confirma el correo de contacto y el plazo de 30 días para borrar. | Pendiente (páginas listas) |
| A5 | Pasar la app a **modo publicado** y que Mora Mora quede como Tech Provider | Después de A1 y A4. Meta no cobra por ser Tech Provider **[confirmado]**. | Pendiente |

| A6 | **TikTok** | Trámites aparte, con TikTok for Business: ver [tiktok.md](tiktok.md). | Pendiente (listo en el código) |

## B. Servidor (InterServer)

| # | Trámite | Detalle | Estado |
|---|---|---|---|
| B1 | **Dominio o subdominio** para el panel y el webhook, con **https** | Meta exige https para el webhook y para el dominio del registro insertado **[confirmado]**. Mora Mora ya tiene dominio: el bot va en un subdominio suyo (nombre **[por definir]**). El certificado lo saca solo Caddy (ver [despliegue.md](despliegue.md)). | Falta crear el subdominio |
| B2 | **Servidor** con Docker | Mora Mora ya tiene servidor en InterServer. Todo (Node.js, PostgreSQL, Redis, ffmpeg) va dentro de Docker con `docker-compose.prod.yml`; el servidor solo necesita Docker. Revisar que le queden recursos libres (para el bot, unos 2 vCPU y 4 GB) **[por confirmar]**. Pasos en [despliegue.md](despliegue.md). | Falta desplegar (configuración lista) |
| B3 | **Copias de seguridad** de la base de datos y monitoreo | La copia diaria dentro del servidor y `/healthz` (base, Redis y worker) ya están. Falta decidir **dónde se guardan las copias fuera del servidor** y **qué servicio externo vigila `/healthz`** (ej. UptimeRobot). | Pendiente (falta elegir destino y monitor) |
| B4 | **Correo saliente (SMTP)** para los avisos a los asesores | Elegir el proveedor y crear la cuenta; configurar SPF y DKIM del dominio remitente; probar con el comando `mail-test` (ver [despliegue.md](despliegue.md), sección Correo). Sin esto, los avisos solo quedan en el log. Opciones: un correo del dominio de Mora Mora (recomendado) o su Gmail con contraseña de aplicación. | Pendiente (se define con el cliente) |
| B5 | **Gemini de pago** | El plan de la app de Gemini (se contrató Google AI Plus el 29/11/2026) es aparte de la API: la suscripción no pasa la API a la capa de pago **[confirmado]**. Para eso hay que activar la facturación de Cloud en el proyecto de AI Studio de la clave (prepago) **[confirmado]**. Google AI Pro y Ultra traen créditos mensuales de Cloud que sirven para la API; si AI Plus los trae: **[por confirmar]**. En la capa de pago, Google no usa los datos **[confirmado]**. Poner la clave del proyecto con facturación en `GEMINI_API_KEY`. | Pendiente (falta la facturación de la API) |

## C. Inversiones Mora Mora

| # | Trámite | Detalle | Estado |
|---|---|---|---|
| C1 | **Portafolio donde viven sus números, la página y el Instagram** | Puede ser el mismo portafolio de A1 o el que Mora Mora ya usa; con al menos una persona de Mora Mora como administradora. La verificación que pide la coexistencia es la de A1 (Mora Mora como Tech Provider). | Pendiente |
| C2 | **Método de pago** en WhatsApp Manager | Tarjeta que pague en USD. Meta cobra los mensajes de la API, como las plantillas de seguimiento, al negocio. Sin método de pago el registro no queda completo **[confirmado]**. | Pendiente |
| C3 | **Teléfonos listos para coexistencia** | WhatsApp Business **versión 2.24.17 o superior** en cada teléfono **[confirmado]**. Confirmar cuál de los dos números usa WhatsApp Business: el 0276-3471346 es fijo **[por confirmar]**. | Pendiente |
| C4 | **Conectar cada número** desde el panel (sección WhatsApp) | Con el teléfono a mano. Aceptar compartir el historial: Meta permite pedirlo una sola vez y dentro de las 24 h siguientes a la conexión **[confirmado]**; el sistema lo pide solo. | Pendiente (después de A y B) |
| C5 | **Plantilla de seguimiento** `seguimiento_consulta` | Crearla en WhatsApp Manager con el texto que está en `config/tenants/inversiones-mora-mora.json` y enviarla a aprobación. La categoría (marketing o utilidad) define el costo **[por confirmar con Meta]**. | Pendiente |
| C6 | **Datos que faltan para el bot** | Hoy figuran sin dato: formas de pago, envíos e instalación, porcentaje de desperdicio para calcular cajas y si abren los domingos (supusimos que no). También faltan la **foto de la fachada** y, si quieren, el enlace de Google Maps. | Pendiente |
| C7 | **Asesores del panel** | Nombre y correo de cada asesor para crear su usuario y quién recibe los avisos por correo. | Pendiente |
| C9 | **Página de Facebook e Instagram profesional** | La cuenta de Instagram tiene que ser profesional (empresa) y estar vinculada a la página de Facebook de Mora Mora, con "Permitir acceso a los mensajes" activado en Instagram (Configuración → Mensajes → Herramientas conectadas) **[confirmado]**. Se conecta desde el panel (Facebook o Instagram → "Iniciar sesión con Facebook"): el servidor cambia el inicio de sesión por un token largo y de ahí saca el token de la página, que no vence **[confirmado]**. Permisos que pide: `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement` y `pages_manage_engagement` (comentarios de la página: leerlos, contestarlos en público y ocultarlos), `instagram_basic`, `instagram_manage_messages` e `instagram_manage_comments`; si se crea una configuración de Facebook Login for Business para esto, su id va en `META_PAGES_CONFIG_ID` (opcional). El comando `channel:connect-meta` sigue sirviendo como plan B. En la app de Meta, el webhook de Instagram necesita además los campos `messaging_postbacks` (preguntas al abrir el chat) y `comments` (comentarios); la forma del aviso de comentarios **[por confirmar]** en la prueba con la cuenta real (M9). | Pendiente (listo en el código) |
| C8 | **Reglas de uso de los teléfonos** | Abrir WhatsApp Business en cada teléfono **al menos cada 13 días**: a los 14 días sin abrir, Meta desconecta el número **[confirmado]**. No contestar desde WhatsApp para Windows: esas respuestas no le llegan al sistema y el bot no se calla **[confirmado]**. Con la coexistencia se pierden en la app algunas funciones: catálogo, etiquetas, respuestas rápidas, mensajes de bienvenida y ausencia, grupos y difusiones nuevas **[confirmado]**. | Pendiente (explicárselo al equipo) |

## D. Prueba final

| # | Trámite | Detalle | Estado |
|---|---|---|---|
| D1 | Conectar un número real y probar todo (guion en [prueba-numero-real.md](prueba-numero-real.md); antes, la revisión `check-meta`) | Mensajes, fotos, videos, documentos, notas de voz, ubicación, mensajes editados y borrados, pase a asesor, archivos que manda el asesor desde el panel, asesor que contesta desde el teléfono, historial, plantilla de seguimiento y aviso de desconexión. En Messenger e Instagram: mensajes, fotos, respuesta del asesor después de 24 h (Human Agent) y textos largos en Instagram (se parten en mensajes de 1000 bytes). | Pendiente |
| D2 | Revisar costos del primer mes | Mensajes de plantilla (Meta) e IA (Gemini). | Pendiente |

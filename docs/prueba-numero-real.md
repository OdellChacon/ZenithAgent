# Prueba con un número real

Guion para el trámite D1: la primera vez que el bot atiende por un número de WhatsApp real (y
por la página e Instagram de Mora Mora). El simulador cubre el sistema por dentro; esta prueba
cubre lo que solo Meta puede confirmar. Se hace con el servidor ya desplegado
([despliegue.md](despliegue.md)) y la app de Meta configurada (trámites A).

**Quiénes:** una persona de GrupoZenith en el panel y otra con un teléfono personal que hace de
cliente. **Duración:** unas 2 horas, más 24 h de espera para lo marcado con ⏱.

Antes de empezar, AI_PROVIDER con la capa de pago (B5): en la gratuita Google puede usar lo que
se le manda.

## 0. Revisión previa (5 minutos)

```bash
sh deploy/admin.sh check-meta --url https://<DOMAIN>
```

Tiene que terminar en "Todo en orden". Revisa `/healthz`, que Meta pueda validar los tres
webhooks, el token de cada cuenta y que la plantilla de seguimiento esté aprobada. No le manda
nada a ningún cliente.

## 1. WhatsApp

Anotar en cada paso ✓ o lo que pasó (captura del teléfono y del panel). Si algo falla, el
detalle está en `zc logs worker` y en el panel (mensaje con "No se envió").

| # | Prueba | Qué debe pasar |
|---|---|---|
| W1 | Conectar el número desde el panel (WhatsApp → Conectar) | Queda "Activo"; si estaba en la app WhatsApp Business, "También en la app del teléfono" y empieza a importar chats anteriores. |
| W2 | El cliente escribe "Hola, ¿tienen porcelanato tipo madera?" | El cliente ve "leído" y "escribiendo…", y recibe fotos del catálogo y la respuesta. |
| W2b | El cliente toca "Responder" sobre una de las fotos (no la última) y pregunta "¿y este en otro tamaño?" | El bot habla de ese producto. En el panel, el mensaje muestra la foto citada; al tocarla, lleva a la foto. |
| W2c | El cliente reacciona con ❤️ a una de las fotos y después la quita | En el panel aparece el ❤️ bajo esa foto y desaparece al quitarla. El bot no responde a la reacción. |
| W2d | El bot pregunta algo con pocas respuestas (ej. "¿para qué espacio es?") | Aparecen botones (hasta 3) o un botón "Ver opciones" con la lista; al tocar una, el bot sigue con esa respuesta. |
| W3 | El cliente manda una foto de un piso | El bot comenta lo que ve y busca algo parecido. |
| W4 | El cliente manda una nota de voz | El bot responde a lo que dijo; en el panel se ve transcrita y se puede escuchar. |
| W5 | El cliente manda un video corto y un PDF | El bot comenta el video; del PDF ofrece un asesor. En el panel se abren los dos. |
| W6 | El cliente manda su ubicación | El panel la muestra con enlace al mapa. |
| W7 | El cliente edita un mensaje y borra otro | El panel muestra "editado" y "El cliente eliminó este mensaje". |
| W8 | El cliente pide precio | Pasa a asesor: sonido y aviso en el panel, y llega el correo. |
| W9 | El asesor toma la conversación y responde, manda una foto, un PDF y un catálogo arrastrado | Todo llega al teléfono; los documentos con su nombre. |
| W10 | El asesor devuelve al bot | El bot vuelve a responder el siguiente mensaje. |
| W10b | Con "El bot y los catálogos" activado en Catálogos, el cliente pide "¿tienen catálogo de grifería?" | Llega el catálogo que corresponde y después el texto. Si se vuelve a pedir, no lo repite. Con el interruptor apagado, el bot no manda archivos. |
| W11 | Desde la app WhatsApp Business del negocio, alguien responde a mano | El bot se calla en ese chat y el panel muestra el mensaje como "desde el teléfono". |
| W12 | ⏱ El cliente no responde | A las ~20 h el bot manda el seguimiento; pasadas 24 h sale la plantilla aprobada. |
| W13 | ⏱ Pasadas 24 h, el asesor intenta escribir | El panel ofrece solo plantillas; la plantilla llega. |
| W14 | Probar el aviso de desconexión: en Meta Business, quitar y volver a dar acceso a la app | Franja roja en el panel y correo; al volver a conectar, desaparece. |
| W14b | Un administrador crea un mensaje predefinido con foto desde WhatsApp → "+ Crear mensaje" | Queda "En revisión"; cuando WhatsApp lo aprueba pasa a "Aprobada". Luego, en un chat de más de 24 h, el asesor lo elige, sube una foto y llega con la foto arriba. **Confirmar aquí la subida de la foto de ejemplo (subida reanudable de Meta)**: es lo único que no se pudo probar contra la documentación. |
| W14c | Si alguien de prueba tiene nombre de usuario de WhatsApp y oculta su número | Se atiende igual: el panel lo muestra como @usuario y el bot y el asesor le responden. |
| W15a | El cliente pide fotos de varios productos (con `PUBLIC_BASE_URL` y `MEDIA_URL_SECRET` configurados) | Llegan en un carrusel deslizable con "Me interesa" y "Ver parecidos". Al tocar uno, el bot sigue con ese producto. **Confirmar aquí que el toque llega como respuesta de botón** (la documentación de Meta no lo muestra para el carrusel). |
| W15b | El bot manda el enlace de la web o del visualizador | Sale como botón ("Ver en la web", "Abrir IMM Visualizer") debajo del texto y abre la página. |
| W16 | Crear el formulario en WhatsApp → Formulario de cotización; luego el cliente pide precio | El panel muestra "Publicado". El bot manda el botón "Pedir cotización"; el cliente lo llena dentro de WhatsApp y sus datos llegan al chat ("📝 Formulario de cotización…"); el bot pasa la conversación al asesor con ese resumen. El asesor también puede mandarlo con el botón del portapapeles junto al clip. |
| W17 | Solo si se conectó el catálogo de Meta (A2e) y se activó el carrito: el cliente pide fotos, agrega productos al carrito y envía el pedido | Los productos llegan con su ficha de WhatsApp; el pedido llega al chat con los nombres y cantidades, y pasa al asesor. Un producto que no esté en Meta sale en el carrusel de fotos. |
| W15 | Revisar la sección WhatsApp del panel al día siguiente de conectar | El número muestra su calidad (de la revisión diaria). El límite de conversaciones y el estado de las plantillas aparecen recién cuando Meta avisa un cambio (por ejemplo, al aprobar una plantilla nueva). |

## 2. Messenger e Instagram

| # | Prueba | Qué debe pasar |
|---|---|---|
| M1 | El cliente escribe a la página de Facebook | El bot responde con fotos y texto; el panel muestra el nombre del cliente. |
| M2 | El cliente escribe por Instagram y manda una foto | Igual que M1; el bot ve la foto. |
| M3 | En Instagram, una respuesta larga del bot | Llega partida en varios mensajes, sin cortes a mitad de palabra. |
| M4 | El asesor responde desde el panel con un catálogo | Llega el archivo y, aparte, el texto. |
| M5 | ⏱ Pasadas 24 h (menos de 7 días), el asesor responde | Llega (etiqueta Human Agent). El bot, en cambio, ya no escribe. |
| M6 | Alguien responde a mano desde la bandeja de Meta Business | El bot se calla en ese chat. |
| M7 | Un administrador conecta la página y su Instagram desde el panel (Instagram → "Iniciar sesión con Facebook") | Aparecen la página y la cuenta como "Funcionando". En Instagram tiene que estar activado "Permitir acceso a los mensajes". |
| M8 | El cliente responde a una historia de la tienda y, aparte, la menciona en su historia | Ambos llegan a la bandeja con la etiqueta de la historia y "Ver historia"; el bot contesta a la respuesta y agradece la mención. |
| M9 | El cliente comenta una publicación o un reel | El comentario aparece en Instagram → Comentarios. Un asesor lo contesta por privado (una sola vez) y la conversación sigue en la bandeja si el cliente responde. Con la respuesta automática activada, la manda el bot. **Confirmar aquí la forma del aviso de comentarios**: es lo único que no se pudo comprobar con la documentación. |
| M10 | Se cargan 2 o 3 preguntas al abrir el chat (Instagram → la cuenta) | Al abrir un chat nuevo desde el teléfono se ven como botones; al tocar una, el bot la responde. |
| M11 | El cliente pide ver varios productos por Messenger y por Instagram (en el teléfono, no en la web) | Llega un carrusel con las fotos, el nombre y los botones «Me interesa» y «Ver parecidos»; al tocar uno, el bot sigue con ese producto. En el panel se ve el carrusel. Si no sale, revisar `PUBLIC_BASE_URL` y `MEDIA_URL_SECRET`. |
| M12 | El cliente lee la respuesta del bot | En el panel, las palomitas pasan a azules ("leído") en Messenger y en Instagram. |
| M13 | Un administrador configura la bienvenida (Facebook → la página: saludo, botón Empezar y menú) y alguien abre el chat de la página por primera vez | Ve el saludo con su nombre y el botón Empezar; el menú aparece en el chat; al tocar una opción del menú, el bot la recibe como texto. **Confirmar aquí el largo máximo del saludo** (se usan 160 caracteres). |
| M14 | Alguien comenta una publicación de la página de Facebook | Aparece en Facebook → Comentarios con su nombre. Se contesta por privado y en público (debajo del comentario) y se puede ocultar. Con la respuesta automática (y la pública) activadas, lo hace el bot. |
| M15 | El cliente entra por un anuncio de clic para enviar mensaje y, otro, por un enlace m.me/ig.me con `?ref=` | En la conversación se ve "Llegó por: Anuncio «…»" o el enlace; en la sección del canal, "De dónde llegan los clientes" los cuenta. |

## 3. TikTok

Con los trámites de [tiktok.md](tiktok.md) hechos y la cuenta conectada desde el panel.

| # | Prueba | Qué debe pasar |
|---|---|---|
| T1 | El cliente le escribe a la cuenta de TikTok y pide fotos | El bot contesta en un solo mensaje, con hasta 3 fotos; el cliente ve "visto" y "escribiendo…". En el panel, palomitas azules cuando lo lee. |
| T2 | El bot hace una pregunta con pocas respuestas | Llega una tarjeta con hasta 3 botones; al tocar uno, el bot sigue. |
| T3 | El cliente entra desde un enlace TikTok.me con `ref` | La conversación muestra "Llegó por: Enlace (…)". |
| T4 | Alguien contesta desde la app de TikTok | El bot se calla en ese chat. |
| T5 | ⏱ Al día siguiente | La cuenta sigue "Funcionando" (el acceso se renovó solo). |
| T6 | El asesor intenta mandar un PDF | El panel muestra que no se pudo: TikTok solo acepta fotos. |

## 4. Cierre

- Borrar los datos del cliente de prueba desde Contactos → su ficha → "Borrar datos" (con un
  usuario dueño o administrador). Su conversación desaparece del panel; si vuelve a escribir,
  empieza de cero.
- Revisar en el panel que no queden mensajes con "No se envió" sin explicación.
- `zc logs worker --since 3h | grep -i error`: anotar cualquier error.
- Revisar el consumo del día en Meta (mensajes de plantilla) y en Google AI Studio (trámite D2).
- Pasar los hallazgos a una lista y corregirlos antes de abrir el número a todos los clientes.

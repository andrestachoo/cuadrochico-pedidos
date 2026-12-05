import { defaultSettings, type Settings } from '@cuadrochico/core';

/**
 * Aviso de privacidad (LFPDPPP). No depende del catálogo: se muestra aunque el servidor no responda.
 * Google también lo pide para autorizar el envío de correos desde el Gmail de Cuadrochico.
 */
export function PrivacyPage({ settings = defaultSettings }: { settings?: Settings }) {
  const { email, instagram } = settings.contact;
  return (
    <article class="card legal">
      <h1>Aviso de privacidad</h1>
      <p>
        <strong>Cuadrochico</strong>, barra de café con domicilio en {settings.fulfillment.pickup.address}, es
        responsable de los datos personales que nos das al hacer un pedido en este sitio.
      </p>

      <h2>Qué datos pedimos</h2>
      <ul>
        <li>Nombre, teléfono y correo electrónico.</li>
        <li>Dirección y referencias, solo si pides entrega a domicilio.</li>
        <li>Lo que pediste, la fecha de entrega y tus notas.</li>
        <li>El comprobante de pago, si pagas por transferencia.</li>
      </ul>
      <p>
        No pedimos datos sensibles. Los datos de tu tarjeta los recibe Mercado Pago; nosotros no los vemos.
      </p>

      <h2>Para qué los usamos</h2>
      <ul>
        <li>Preparar y entregar tu pedido, y cobrarlo.</li>
        <li>Mandarte la liga de tu pedido y avisos sobre él: pago, cambios, cancelación o entrega.</li>
        <li>Llamarte o escribirte si hay algún problema con tu pedido.</li>
      </ul>
      <p>No los usamos para publicidad ni los vendemos.</p>

      <h2>Con quién los compartimos</h2>
      <p>
        Solo con los servicios que necesitamos para operar: Mercado Pago (cobros), Google (correo y calendario
        de entregas), Telegram (avisos internos del equipo) y Cloudflare (donde vive este sitio). Cada uno los
        trata bajo sus propias políticas y solo para ese fin.
      </p>

      <h2>Cuánto tiempo los guardamos</h2>
      <p>
        Mientras sean necesarios para tu pedido y para cumplir nuestras obligaciones fiscales y contables.
      </p>

      <h2>Tus derechos</h2>
      <p>
        Puedes pedirnos ver, corregir o borrar tus datos, u oponerte a su uso (derechos ARCO), y retirar tu
        consentimiento.
        {email ? (
          <>
            {' '}
            Escríbenos a <a href={`mailto:${email}`}>{email}</a>
          </>
        ) : null}
        {email && instagram ? ' o ' : ' '}
        {instagram ? (
          <>
            por Instagram a{' '}
            <a href={`https://instagram.com/${instagram}`} target="_blank" rel="noopener noreferrer">
              @{instagram}
            </a>
          </>
        ) : null}
        , con tu nombre y el código de tu pedido. Te respondemos en un máximo de 20 días hábiles.
      </p>

      <h2>Cambios a este aviso</h2>
      <p>Si cambia, lo publicaremos en esta misma página.</p>
      <p class="muted">Última actualización: 5 de diciembre de 2026.</p>
    </article>
  );
}

/** Integration code snippets shown in the dashboard. */

export function origin(): string {
  return window.location.origin;
}

export function browserSnippet(clientKey: string, experimentKey = 'my-experiment', variants: string[] = ['control', 'treatment']): string {
  const treatment = variants[1] ?? 'treatment';
  return `<script src="${origin()}/sdk/splitlab.js"></script>
<script>
  const client = new Splitlab.Client({
    apiHost: '${origin()}',
    clientKey: '${clientKey}',
    dimensions: ['country', 'plan'], // optional: attributes to break results down by
  });

  client.init().then(() => {
    // Omit the id for a persistent anonymous id; pass your user id after login.
    const user = client.user(window.currentUserId, { country: 'PT', plan: 'free' });

    // Ask for the variant where it is rendered: this logs the exposure.
    if (user.getVariant('${experimentKey}') === '${treatment}') {
      // ...render the ${treatment} experience
    }

    // Track the events your metrics are built on.
    document.querySelector('#buy')?.addEventListener('click', () => user.track('purchase', 49.9));
  });
</script>`;
}

export function nodeSnippet(clientKey: string, experimentKey = 'my-experiment', variants: string[] = ['control', 'treatment']): string {
  const treatment = variants[1] ?? 'treatment';
  return `// npm: copy dist/sdk/splitlab.mjs into your project (or publish it to your registry)
import { SplitlabClient } from './splitlab.mjs';

const splitlab = new SplitlabClient({ apiHost: '${origin()}', clientKey: '${clientKey}' });
await splitlab.init(); // refreshes the config every 60s in Node

app.get('/checkout', (req, res) => {
  const user = splitlab.user(req.user.id, { country: req.user.country });
  const variant = user.getVariant('${experimentKey}'); // assignment is local and instant
  res.render(variant === '${treatment}' ? 'checkout-new' : 'checkout');
});

app.post('/orders', (req, res) => {
  splitlab.user(req.user.id).track('purchase', req.body.total);
  // ...
});

process.on('SIGTERM', () => splitlab.close()); // flush queued events`;
}

export function restSnippet(clientKey: string, experimentKey = 'my-experiment', variant = 'treatment'): string {
  return `# Server-side assignment (any language). logExposures records the exposure for enrolled users.
curl -s ${origin()}/api/sdk/assign \\
  -H 'Content-Type: application/json' \\
  -d '{"clientKey":"${clientKey}","userId":"user-123","attributes":{"country":"PT"},"experiments":["${experimentKey}"],"logExposures":true}'

# Track events (batch up to 500 per request)
curl -s ${origin()}/api/sdk/events \\
  -H 'Content-Type: application/json' \\
  -d '{"clientKey":"${clientKey}","sentAt":'$(date +%s000)',"events":[
        {"type":"track","userId":"user-123","name":"purchase","value":49.9},
        {"type":"exposure","userId":"user-456","experiment":"${experimentKey}","variant":"${variant}"}
      ]}'`;
}

export const hashingSpec = `Assignment is deterministic, so any language can reproduce it from the config
returned by GET /api/sdk/config:

  bucket(s)        = murmur3_x86_32(utf8(s), seed=0) / 2^32          # in [0, 1)
  enrolled         = layer ? layer.start <= bucket(layer.key + "|layer|" + userId) < layer.end
                           : bucket(seed + "|coverage|" + userId) < coverage
  variant          = first variant whose cumulative weight > bucket(seed + "|variant|" + userId) * totalWeight

Targeting conditions (all must match) are evaluated before enrollment. Stopped
experiments serve rolloutVariant (or control) to everyone and are never logged.
Test vector: murmur3("seed123|variant|user-42") = 838550235`;

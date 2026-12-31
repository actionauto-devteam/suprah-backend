import fs from 'fs';
import path from 'path';

/**
 * The website purchase widget runs on dealer sites (actionautoutah.com), which are not
 * app origins in CORS_ORIGIN. The app-wide CORS check rejects unknown origins with an
 * error (HTTP 500, no Access-Control-Allow-Origin), which browsers report as
 * "Failed to fetch". The widget routes must therefore be mounted before that check,
 * like the CRM extension routes, so their own per-dealer widgetCors applies.
 */
describe('website purchase widget CORS mount', () => {
  const server = fs.readFileSync(path.join(__dirname, '../../src/server.ts'), 'utf8');

  it('mounts /api/public/deal-desk before the app-wide CORS middleware', () => {
    const widgetMount = server.indexOf('app.use("/api/public/deal-desk", dealDeskPublicRoute)');
    const appCors = server.indexOf('app.use(cors(corsOptions))');
    expect(widgetMount).toBeGreaterThan(-1);
    expect(appCors).toBeGreaterThan(-1);
    expect(widgetMount).toBeLessThan(appCors);
  });

  it('mounts the widget after the JSON body parser so POST estimate/deals still parse', () => {
    const widgetMount = server.indexOf('app.use("/api/public/deal-desk", dealDeskPublicRoute)');
    const jsonParser = server.indexOf('return jsonParser(req, res, next);');
    expect(jsonParser).toBeGreaterThan(-1);
    expect(widgetMount).toBeGreaterThan(jsonParser);
  });

  it('keeps per-dealer CORS on the widget routes', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/dealDeskPublic.routes.ts'), 'utf8');
    expect(routes).toContain("router.use('/:orgKey', widgetCors)");
  });
});

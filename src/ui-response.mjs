import { selectLanguage, textFor } from '../public/ui/core/i18n.js';
import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createRenderer } from './render.mjs';
import { matchUiRoute } from './ui-routes.mjs';
import { sendJson } from './http.mjs';
import { here } from './paths.mjs';

const publicDir = join(here, '..', 'public');
const uiDir = join(publicDir, 'ui');
const viewsDir = join(here, '..', 'views');
const renderView = createRenderer(viewsDir);
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };
const pageTitles = {
  overview: 'Overview',
  setup: 'Host & runtimes',
  projects: 'Applications',
  deployments: 'Deployments',
  credentials: 'Credentials',
  databases: 'Databases',
  tunnel: 'Cloudflare Tunnel',
  activity: 'Activity',
  settings: 'Settings',
  'settings-account': 'Account & CLI',
  'settings-updates': 'System updates',
  'settings-monitor': 'Monitor Logs Token',
  members: 'Team & organizations',
  invite: 'Join the workspace.',
  'projects-new': 'New application',
  'projects-new-repository': 'New application',
  'projects-new-review': 'New application',
  'project-logs': 'Logs',
  'database-console': 'Database Console',
  mail: 'Mail',
  webmail: 'Webmail',
  'mail-setup': 'Mail Setup'
};

export async function serveStatic(pathname, response, searchParams, headers = {}) {
  const route = matchUiRoute(pathname, searchParams);
  if (route) {
    const preference = headers.cookie?.match(/(?:^|; *)strckro_language=(en|th)(?:;|$)/)?.[1];
    const tags = (headers['accept-language'] || '').split(',').map(entry => entry.trim().split(';')[0]);
    const language = selectLanguage(preference, tags);
    const html = await renderView.render(route.view, {
      page: route.page,
      view: route.view,
      language, opening: textFor(language, 'Opening your workspace…'),
      title: textFor(language, pageTitles[route.view] || pageTitles[route.page] || 'Strckro'),
      flowMode: route.params.mode || '',
      editSlug: route.params.slug || ''
    }, ['mail', 'webmail'].includes(route.page) ? 'mail-layout' : 'layout');
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    return response.end(html);
  }
  if (!pathname.startsWith('/ui/')) return sendJson(response, 404, { error: 'Not found.' });
  const requestedAsset = pathname.slice('/ui/'.length);
  const assetPath = resolve(uiDir, requestedAsset);
  const relativeAssetPath = relative(uiDir, assetPath);
  if (!requestedAsset || relativeAssetPath === '..' || relativeAssetPath.startsWith(`..${sep}`) || isAbsolute(relativeAssetPath)) return sendJson(response, 404, { error: 'Not found.' });
  try {
    const body = await readFile(assetPath);
    const type = contentTypes[extname(assetPath)] ?? 'application/octet-stream';
    response.writeHead(200, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    response.end(body);
  } catch (error) {
    if (error.code === 'ENOENT') return sendJson(response, 404, { error: 'Not found.' });
    throw error;
  }
}

const { resolve, sep, extname } = require('node:path');
const { pathToFileURL } = require('node:url');
function route(input, root) {
    const url = new URL(input);
    if (url.protocol !== 'oneyes-canvas:' || url.host !== 'app') throw new Error('拒绝访问');
    if (url.pathname === '/image-download') {
        const target = new URL(url.searchParams.get('url'));
        if (target.protocol !== 'https:' || target.username || target.password) throw new Error('无效图片地址');
        return { image: target.href };
    }
    if (url.pathname === '/proxy') {
        const target = new URL(url.searchParams.get('url'));
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('无效代理目标');
        return { api: target.href, proxy: true };
    }
    if (url.pathname === '/webdav') {
        const target = new URL(url.searchParams.get('url'));
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash) throw new Error('无效 WebDAV 地址');
        return { webdav: target.href };
    }
    if (url.pathname.startsWith('/oneyes-api/')) {
        const path = url.pathname.slice('/oneyes-api'.length);
        if (path === '/api/v1/model-plaza' && !url.search) return { apis: ['https://oneyes.ai', 'https://api.oneyes.ai'].map(base => base + path), anonymous: true };
        if (!/^\/v1\//.test(path) && !/^\/v1beta\/models(?:\/[^/]+:(?:generateContent|streamGenerateContent))?$/.test(path)) throw new Error('无效接口');
        return { apis: ['https://oneyes.ai', 'https://api.oneyes.ai'].map(base => base + path + url.search) };
    }
    const path = resolve(root, '.' + decodeURIComponent(url.pathname));
    if (path !== root && !path.startsWith(root + sep)) throw new Error('无效路径');
    return { file: pathToFileURL(extname(path) ? path : resolve(root, 'index.html')).href };
}
// These requests are classified in the renderer, which knows the image task
// phase and whether the user cancelled it. Other asset loads still need a report.
function rendererReportsImage(request) {
    const url = new URL(request.url);
    if (url.protocol !== 'oneyes-canvas:' || url.host !== 'app') return false;
    if (request.method === 'POST') return /^\/oneyes-api\/v1\/images\/(?:generations|edits)(?:\/async)?$/.test(url.pathname);
    if (request.method !== 'GET') return false;
    return /^\/oneyes-api\/v1\/images\/tasks\/[^/]+$/.test(url.pathname) ||
        (url.pathname === '/image-download' && url.searchParams.get('task') === '1');
}
module.exports = { route, rendererReportsImage };

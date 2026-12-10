function configurePermissions(session, canUseMicrophone = () => false) {
    // Chromium still requires a user gesture; automatic-fullscreen stays denied.
    const trusted = (contents, details) => contents && !contents.isDestroyed() && details.isMainFrame === true
        && details.requestingUrl?.startsWith('oneyes-canvas://app/')
        && details.requestingUrl === contents.mainFrame.url;
    const allowed = (contents, permission, details, audio) => trusted(contents, details) &&
        (permission === 'fullscreen' || permission === 'media' && audio && canUseMicrophone(contents));
    session.setPermissionRequestHandler((contents, permission, callback, details) =>
        callback(Boolean(allowed(contents, permission, details, details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'))));
    session.setPermissionCheckHandler((contents, permission, _origin, details) =>
        Boolean(allowed(contents, permission, details, details.mediaType === 'audio')));
}
module.exports = { configurePermissions };

// scripts/rsync.mjs
export function rsyncDestination(destination, ssh = process.env.RSYNC_RSH || 'ssh') {
    if (!destination.startsWith('ssh://')) {
        if (destination.includes('://') || destination.startsWith('-'))
            throw Error('Invalid rsync destination');
        return { target: destination, options: [] };
    }
    const url = new URL(destination);
    if (
        url.password ||
        url.search ||
        url.hash ||
        !/^[\w.-]*$/.test(url.username) ||
        !/^(?:[\w.][\w.-]*|\[[\da-f:]+\])$/i.test(url.hostname) ||
        url.pathname.length < 2 ||
        /[\0\r\n]/.test(decodeURIComponent(url.pathname))
    )
        throw Error('Use ssh://[user@]host[:port]/absolute/path/ without credentials');
    const host = (url.username ? url.username + '@' : '') + url.hostname;
    return {
        target: host + ':' + decodeURIComponent(url.pathname),
        options: ['--protect-args', '-e', url.port ? ssh + ' -p ' + url.port : ssh],
    };
}

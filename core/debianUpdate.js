import {compareVersions, parseSha256Sums} from './updateManager.js';

const PACKAGE = 'gnome-shell-extension-quick-chat';

// Keep all privilege transitions behind an explicit confirmation in preferences.
// Command arguments are fixed locally, never taken from release notes or URLs.
export async function applyDebianUpdate(release, currentVersion, {
    systemOnly, download, checksum, stage, command, authorize, checkCancelled,
}) {
    const {version, deb} = release;
    if (!release.hasUpdate || compareVersions(version, currentVersion) <= 0 ||
        !deb || !release.checksum || deb.name !== `${PACKAGE}_${version}_all.deb`)
        throw new Error('没有可验证的系统更新');

    async function verifyInstalled(expected) {
        const fields = await command(['/usr/bin/dpkg-query', '-W',
            '-f=${db:Status-Status} ${Version} ${Architecture}', PACKAGE]);
        if (fields !== `installed ${expected} all` || !systemOnly())
            throw new Error('系统包版本或安装位置已变化，请重新检查');
    }

    await verifyInstalled(currentVersion);
    const sums = await download(release.checksum);
    const expected = parseSha256Sums(new TextDecoder().decode(sums), deb.name);
    if (!expected || expected !== deb.sha256)
        throw new Error('DEB 校验清单与发布摘要不符');
    const bytes = await download(deb);
    if (bytes.length !== deb.size || checksum(bytes) !== expected)
        throw new Error('下载的 DEB 校验失败');
    const path = await stage(bytes);
    for (const [field, value] of [['Package', PACKAGE], ['Version', version], ['Architecture', 'all']]) {
        if (await command(['/usr/bin/dpkg-deb', '-f', path, field]) !== value)
            throw new Error('安装包名称、版本或架构不符');
    }
    await verifyInstalled(currentVersion);
    checkCancelled();
    await authorize(['/usr/bin/pkexec', '--disable-internal-agent', '/usr/bin/apt-get',
        'install', '--no-remove', '--no-install-recommends', '-y', path]);
    await verifyInstalled(version);
}

// tests/browser/platform/account-profiles.browser.mjs
import { runBrowserPage } from '../../helpers/browser-page.mjs';

for (const mobile of [false, true]) {
    const calls = [];
    const regular = {
        settings: {
            'plugin.ide.editor-font-size': 15,
            language: 'de',
            'lyrelabs-workspace': { theme: 'light' },
        },
        properties: { 'lyrelabs-workspace:global': { page: 'sessions' } },
    };
    const narrow = {
        settings: { 'plugin.ide.editor-font-size': 16 },
        properties: { 'lyrelabs-sidebarExpanded:global': false },
    };
    await runBrowserPage(
        `<!doctype html><html><body><script type="module">
    try {
        const {appConfig} = await import('./src/app-config.js');
        const {config} = await import('./src/config.js');
        const {readConfig} = await import('./src/workspace/state/properties.js');
        const {readPluginSetting} = await import('./src/plugin-host/catalogue.js');
        const {loadUserDataOverrides} = await import('./src/auth/overrides.js');
        appConfig.userdataProfiles = {
            enableLocalOverrides:true,
            mobileMedia: '${mobile ? '(min-width: 0px)' : '(max-width: 0px)'}',
            default:{settings:{'lyrelabs-workspace':{chatVision:true}}},
            mobile:{properties:{'lyrelabs-preview:global':{continuous:true}}},
        };
        const locale = await loadUserDataOverrides();
        const check = (ok,message) => {if (!ok) throw Error(message)};
        check(locale === 'de','language');
        check(config.userdata.options.preview.continuous === ${mobile},'mobile preview');
        check(config.userdata.default.globalProperties.sidebarExpanded === ${!mobile},'mobile sidebar');
        check(readConfig(localStorage,'properties').page === 'sessions','page');
        check(readConfig(localStorage,'settings').chatVision,'nested defaults');
        check(readConfig(localStorage,'settings').theme === 'light','nested overrides');
        check(readPluginSetting('ide','editor-font-size') === ${mobile ? 16 : 15},'font');
        localStorage.setItem('texlyre-settings',JSON.stringify({'plugin.ide.editor-font-size':21}));
        check(readPluginSetting('ide','editor-font-size') === 21,'saved preference');
        await fetch('/result',{method:'POST',body:'OK'});
    } catch(error) {
        await fetch('/result',{method:'POST',body:String(error)});
    }
    </script></body></html>`,
        {
            modules: new Map([
                ['/userdata.local.json', JSON.stringify(regular)],
                ['/userdata.local.mobile.json', JSON.stringify(narrow)],
            ]),
            onRequest: (path) => calls.push(path),
        },
    );
    if (calls.includes('/userdata.local.mobile.json') !== mobile)
        throw Error('Loaded the wrong device profile');
}

import pkg from '../package.json' with { type: 'json' };
import { createApp } from '@aotui/sdk';
import { initializeIDE } from './tui/ScopedIDEApp.js';

const ideApp: ReturnType<typeof createApp> = createApp({ app_name: pkg.aotui.app_name, initialize: initializeIDE });

export default ideApp;

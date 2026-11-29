import type { API } from 'homebridge';

import { SwidgetErvPlatform } from './platform';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings';

export = (api: API): void => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, SwidgetErvPlatform);
};

import {
    agyBinarySetting,
    defaultModeSetting,
    defaultModelSetting,
    mainSection,
    plugin,
    systemPromptSetting,
} from "./shared/contracts";

export const descriptor = plugin.descriptor([
    mainSection,
    defaultModelSetting,
    defaultModeSetting,
    systemPromptSetting,
    agyBinarySetting,
]);

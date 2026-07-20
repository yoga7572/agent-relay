const { withEntitlementsPlist } = require("expo/config-plugins");

// Free personal Apple developer teams cannot provision the Push Notifications
// capability. Strip the aps-environment entitlement that expo-notifications
// injects so `expo prebuild` output stays signable with a personal team.
// Remote push is unused in this fork (notifications flow over the relay
// connection); local notifications keep working without this entitlement.
module.exports = function withNoPushEntitlement(config) {
  return withEntitlementsPlist(config, (pluginConfig) => {
    delete pluginConfig.modResults["aps-environment"];
    return pluginConfig;
  });
};

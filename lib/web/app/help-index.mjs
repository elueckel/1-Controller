export default {
 "page.unknown": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.help": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.home.overview": {
  "page": "/",
  "anchor": null,
  "fields": [],
  "related": [
   "page.system.setup"
  ],
  "audience": "admin"
 },
 "home.today": {
  "page": "/",
  "anchor": "today",
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "alerts.centre": {
  "page": "/",
  "anchor": "alerts",
  "fields": [],
  "related": [
   "alerts.battery"
  ],
  "audience": "admin"
 },
 "alerts.battery": {
  "page": "/",
  "anchor": "alerts",
  "fields": [],
  "related": [
   "alerts.centre"
  ],
  "audience": "admin"
 },
 "page.home.log": {
  "page": "/log",
  "anchor": null,
  "fields": [],
  "related": [
   "log.retention",
   "rules.log"
  ],
  "audience": "admin"
 },
 "log.retention": {
  "page": "/log",
  "anchor": null,
  "fields": [],
  "related": [
   "page.home.log"
  ],
  "audience": "admin"
 },
 "page.devices.all": {
  "page": "/devices",
  "anchor": null,
  "fields": [],
  "related": [
   "devices.overview",
   "manual.hold"
  ],
  "audience": "admin"
 },
 "page.devices.groups": {
  "page": "/groups",
  "anchor": null,
  "fields": [],
  "related": [
   "groups.kind"
  ],
  "audience": "admin"
 },
 "page.devices.locks": {
  "page": "/hm",
  "anchor": null,
  "fields": [],
  "related": [
   "hm.pins",
   "who.can.see"
  ],
  "audience": "admin"
 },
 "page.devices.appliances": {
  "page": "/quick",
  "anchor": null,
  "fields": [],
  "related": [
   "appliances.stages",
   "appliances.calibration"
  ],
  "audience": "admin"
 },
 "page.devices.add": {
  "page": "/shelly",
  "anchor": null,
  "fields": [],
  "related": [
   "shelly.password"
  ],
  "audience": "admin"
 },
 "page.automation.rules": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.how",
   "rules.conditions",
   "rules.testrun"
  ],
  "audience": "admin"
 },
 "page.automation.quick": {
  "page": "/quick",
  "anchor": null,
  "fields": [],
  "related": [
   "quick.how",
   "quick.stairs",
   "quick.button",
   "quick.brightness",
   "page.automation.rules"
  ],
  "audience": "admin"
 },
 "quick.how": {
  "page": "/quick",
  "anchor": null,
  "fields": [],
  "related": [
   "quick.stairs"
  ],
  "audience": "admin"
 },
 "quick.stairs": {
  "page": "/quick",
  "anchor": null,
  "fields": [],
  "related": [
   "quick.how",
   "quick.button"
  ],
  "audience": "admin"
 },
 "quick.button": {
  "page": "/quick",
  "anchor": null,
  "fields": [],
  "related": [
   "quick.how",
   "quick.stairs"
  ],
  "audience": "admin"
 },
 "quick.brightness": {
  "page": "/quick",
  "anchor": null,
  "fields": [],
  "related": [
   "quick.how",
   "page.climate.shading"
  ],
  "audience": "admin"
 },
 "page.automation.ideas": {
  "page": "/starter-ideas",
  "anchor": null,
  "fields": [],
  "related": [
   "ideas.how",
   "page.automation.rules"
  ],
  "audience": "admin"
 },
 "ideas.how": {
  "page": "/starter-ideas",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.testrun"
  ],
  "audience": "admin"
 },
 "page.automation.ai": {
  "page": "/ai",
  "anchor": null,
  "fields": [],
  "related": [
   "ai.provider",
   "ai.chat"
  ],
  "audience": "admin"
 },
 "ai.provider": {
  "page": "/ai-settings",
  "anchor": "provider",
  "fields": [],
  "related": [
   "page.automation.ai"
  ],
  "audience": "admin"
 },
 "ai.chat": {
  "page": "/ai-settings",
  "anchor": "chat",
  "fields": [],
  "related": [
   "ai.provider"
  ],
  "audience": "admin"
 },
 "page.climate.heating": {
  "page": "/climate",
  "anchor": null,
  "fields": [],
  "related": [
   "climate.testmode"
  ],
  "audience": "admin"
 },
 "page.climate.shading": {
  "page": "/shading",
  "anchor": null,
  "fields": [],
  "related": [
   "climate.facades",
   "shading.tilt"
  ],
  "audience": "admin"
 },
 "climate.facades": {
  "page": "/shading",
  "anchor": null,
  "fields": [],
  "related": [
   "shading.tilt"
  ],
  "audience": "admin"
 },
 "page.weather.stations": {
  "page": "/ecowitt",
  "anchor": null,
  "fields": [],
  "related": [
   "ecowitt.push",
   "ecowitt.open"
  ],
  "audience": "admin"
 },
 "ecowitt.push": {
  "page": "/ecowitt",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.stations"
  ],
  "audience": "admin"
 },
 "ecowitt.open": {
  "page": "/ecowitt",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.stations"
  ],
  "audience": "admin"
 },
 "page.weather.forecast": {
  "page": "/forecast",
  "anchor": null,
  "fields": [],
  "related": [
   "forecast.provider",
   "forecast.pv"
  ],
  "audience": "admin"
 },
 "forecast.provider": {
  "page": "/forecast",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.forecast"
  ],
  "audience": "admin"
 },
 "forecast.pv": {
  "page": "/forecast",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.forecast"
  ],
  "audience": "admin"
 },
 "page.weather.warnings": {
  "page": "/warnings",
  "anchor": null,
  "fields": [],
  "related": [
   "warnings.heat",
   "warnings.frost",
   "warnings.storm",
   "warnings.reset",
   "warnings.test",
   "warnings.notify"
  ],
  "audience": "admin"
 },
 "warnings.heat": {
  "page": "/warnings",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.warnings",
   "warnings.reset"
  ],
  "audience": "admin"
 },
 "warnings.frost": {
  "page": "/warnings",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.warnings",
   "warnings.reset"
  ],
  "audience": "admin"
 },
 "warnings.storm": {
  "page": "/warnings",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.warnings",
   "warnings.reset"
  ],
  "audience": "admin"
 },
 "warnings.reset": {
  "page": "/warnings",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.warnings"
  ],
  "audience": "admin"
 },
 "warnings.test": {
  "page": "/warnings",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.warnings"
  ],
  "audience": "admin"
 },
 "warnings.notify": {
  "page": "/warnings",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.warnings"
  ],
  "audience": "admin"
 },
 "page.weather.wunderground": {
  "page": "/wunderground",
  "anchor": null,
  "fields": [],
  "related": [
   "wu.quota",
   "wu.upload"
  ],
  "audience": "admin"
 },
 "wu.quota": {
  "page": "/wunderground",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.wunderground"
  ],
  "audience": "admin"
 },
 "wu.upload": {
  "page": "/wunderground",
  "anchor": null,
  "fields": [],
  "related": [
   "page.weather.wunderground"
  ],
  "audience": "admin"
 },
 "page.devices.solar": {
  "page": "/sigenergy",
  "anchor": null,
  "fields": [],
  "related": [
   "sigenergy.modbus",
   "sigenergy.signs"
  ],
  "audience": "admin"
 },
 "hm.pins": {
  "page": "/hm",
  "anchor": null,
  "fields": [],
  "related": [
   "page.devices.locks"
  ],
  "audience": "admin"
 },
 "shelly.password": {
  "page": "/shelly",
  "anchor": null,
  "fields": [],
  "related": [
   "page.devices.add"
  ],
  "audience": "admin"
 },
 "sigenergy.modbus": {
  "page": "/sigenergy",
  "anchor": null,
  "fields": [],
  "related": [
   "page.devices.solar",
   "sigenergy.signs"
  ],
  "audience": "admin"
 },
 "sigenergy.signs": {
  "page": "/sigenergy",
  "anchor": null,
  "fields": [],
  "related": [
   "page.devices.solar",
   "sigenergy.modbus"
  ],
  "audience": "admin"
 },
 "page.energy.history": {
  "page": "/history",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.energy.reports": {
  "page": "/mail-reports",
  "anchor": null,
  "fields": [],
  "related": [
   "mailreports.send",
   "page.people.channels"
  ],
  "audience": "admin"
 },
 "mailreports.send": {
  "page": "/mail-reports",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "history.wind": {
  "page": "/history",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.energy.storage": {
  "page": "/recording",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.people.panels": {
  "page": "/panels",
  "anchor": null,
  "fields": [],
  "related": [
   "panels.tiles",
   "panels.publish",
   "who.can.see",
   "app.guest",
   "app.pin"
  ],
  "audience": "admin"
 },
 "page.people.users": {
  "page": "/people",
  "anchor": null,
  "fields": [],
  "related": [
   "panels.people",
   "app.pin",
   "app.guest"
  ],
  "audience": "admin"
 },
 "page.people.presence": {
  "page": "/presence",
  "anchor": null,
  "fields": [],
  "related": [
   "page.people.users"
  ],
  "audience": "admin"
 },
 "page.people.push": {
  "page": "/push",
  "anchor": null,
  "fields": [],
  "related": [
   "push.events",
   "push.https"
  ],
  "audience": "admin"
 },
 "push.events": {
  "page": "/push",
  "anchor": "events",
  "fields": [],
  "related": [
   "push.https"
  ],
  "audience": "admin"
 },
 "push.https": {
  "page": "/push",
  "anchor": "settings",
  "fields": [],
  "related": [
   "push.events"
  ],
  "audience": "admin"
 },
 "page.people.channels": {
  "page": "/channels",
  "anchor": null,
  "fields": [],
  "related": [
   "channels.ntfy",
   "channels.smtp"
  ],
  "audience": "admin"
 },
 "channels.ntfy": {
  "page": "/channels",
  "anchor": null,
  "fields": [],
  "related": [
   "page.people.channels"
  ],
  "audience": "admin"
 },
 "channels.smtp": {
  "page": "/channels",
  "anchor": null,
  "fields": [],
  "related": [
   "page.people.channels"
  ],
  "audience": "admin"
 },
 "page.system.password": {
  "page": "/password",
  "anchor": null,
  "fields": [],
  "related": [
   "password.admin",
   "password.forgot"
  ],
  "audience": "admin"
 },
 "page.system.backups": {
  "page": "/system",
  "anchor": null,
  "fields": [],
  "related": [
   "backup.schedule",
   "backup.smb"
  ],
  "audience": "admin"
 },
 "page.system.about": {
  "page": "/about",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.system.migrate": {
  "page": "/migrate",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.how"
  ],
  "audience": "admin"
 },
 "page.system.hcu": {
  "page": "/hcu",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.system.ai": {
  "page": "/ai-settings",
  "anchor": null,
  "fields": [],
  "related": [
   "ai.provider",
   "ai.chat",
   "page.automation.ai"
  ],
  "audience": "admin"
 },
 "page.system.setup": {
  "page": "/setup",
  "anchor": null,
  "fields": [],
  "related": [
   "start.first",
   "password.admin"
  ],
  "audience": "admin"
 },
 "rules.how": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.conditions",
   "rules.branches",
   "rules.testrun"
  ],
  "audience": "admin"
 },
 "rules.needs": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.how"
  ],
  "audience": "admin"
 },
 "rules.conditions": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.how",
   "rules.branches"
  ],
  "audience": "admin"
 },
 "rules.branches": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.conditions"
  ],
  "audience": "admin"
 },
 "rules.cooldown": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "manual.hold"
  ],
  "audience": "admin"
 },
 "rules.unreachable": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.conditions"
  ],
  "audience": "admin"
 },
 "rules.testrun": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.log"
  ],
  "audience": "admin"
 },
 "inuse": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "rules.log": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.testrun"
  ],
  "audience": "admin"
 },
 "manual.hold": {
  "page": "/rules",
  "anchor": null,
  "fields": [],
  "related": [
   "rules.cooldown"
  ],
  "audience": "admin"
 },
 "shading.tilt": {
  "page": "/shading",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "climate.inputs": {
  "page": "/climate",
  "anchor": null,
  "fields": [],
  "related": [
   "climate.meaning"
  ],
  "audience": "admin"
 },
 "climate.meaning": {
  "page": "/climate",
  "anchor": null,
  "fields": [],
  "related": [
   "climate.inputs"
  ],
  "audience": "admin"
 },
 "climate.overview": {
  "page": "/climate",
  "anchor": null,
  "fields": [],
  "related": [
   "climate.log"
  ],
  "audience": "admin"
 },
 "climate.log": {
  "page": "/climate",
  "anchor": null,
  "fields": [],
  "related": [
   "climate.overview"
  ],
  "audience": "admin"
 },
 "climate.testmode": {
  "page": "/climate",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "backup.schedule": {
  "page": "/system",
  "anchor": null,
  "fields": [
   "at",
   "retentionDays"
  ],
  "related": [
   "backup.smb"
  ],
  "audience": "admin"
 },
 "backup.smb": {
  "page": "/system",
  "anchor": "ac-smb",
  "fields": [
   "host",
   "share",
   "username",
   "password",
   "domain",
   "remoteDir",
   "onShutdown"
  ],
  "related": [
   "backup.schedule"
  ],
  "audience": "admin"
 },
 "password.admin": {
  "page": "/password",
  "anchor": null,
  "fields": [],
  "related": [
   "password.forgot",
   "who.can.see"
  ],
  "audience": "admin"
 },
 "password.forgot": {
  "page": "/password",
  "anchor": null,
  "fields": [],
  "related": [
   "password.admin"
  ],
  "audience": "admin"
 },
 "app.guest": {
  "page": "/people",
  "anchor": null,
  "fields": [],
  "related": [
   "who.can.see",
   "app.pin"
  ],
  "audience": "both"
 },
 "app.pin": {
  "page": "/people",
  "anchor": null,
  "fields": [],
  "related": [
   "app.guest"
  ],
  "audience": "both"
 },
 "app.install": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [
   "access.vpn"
  ],
  "audience": "both"
 },
 "app.tiles": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [
   "app.offline"
  ],
  "audience": "app"
 },
 "app.energy": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "app"
 },
 "app.climate": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [
   "app.tiles"
  ],
  "audience": "app"
 },
 "app.alerts": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [
   "app.tiles"
  ],
  "audience": "app"
 },
 "app.chat": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "app"
 },
 "app.offline": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [
   "app.tiles"
  ],
  "audience": "app"
 },
 "access.vpn": {
  "page": "/help",
  "anchor": null,
  "fields": [],
  "related": [
   "app.install",
   "password.admin"
  ],
  "audience": "admin"
 },
 "who.can.see": {
  "page": "/panels",
  "anchor": null,
  "fields": [],
  "related": [
   "password.admin"
  ],
  "audience": "both"
 },
 "start.first": {
  "page": "/setup",
  "anchor": null,
  "fields": [],
  "related": [
   "password.admin",
   "devices.overview"
  ],
  "audience": "admin"
 },
 "devices.overview": {
  "page": "/devices",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "panels.tiles": {
  "page": "/panels",
  "anchor": null,
  "fields": [],
  "related": [
   "who.can.see",
   "panels.publish"
  ],
  "audience": "admin"
 },
 "panels.people": {
  "page": "/people",
  "anchor": "users-card",
  "fields": [],
  "related": [
   "app.pin",
   "app.guest",
   "who.can.see"
  ],
  "audience": "admin"
 },
 "panels.starter": {
  "page": "/panels",
  "anchor": "panels-starter",
  "fields": [],
  "related": [
   "panels.publish",
   "who.can.see"
  ],
  "audience": "admin"
 },
 "panels.publish": {
  "page": "/panels",
  "anchor": null,
  "fields": [],
  "related": [
   "panels.tiles",
   "who.can.see"
  ],
  "audience": "admin"
 },
 "page.automation.variables": {
  "page": "/variables",
  "anchor": null,
  "fields": [],
  "related": [
   "variables.how"
  ],
  "audience": "admin"
 },
 "variables.how": {
  "page": "/variables",
  "anchor": null,
  "fields": [],
  "related": [
   "page.automation.variables",
   "inuse"
  ],
  "audience": "admin"
 },
 "page.automation.schedules": {
  "page": "/schedules",
  "anchor": null,
  "fields": [],
  "related": [
   "schedules.how"
  ],
  "audience": "admin"
 },
 "schedules.how": {
  "page": "/schedules",
  "anchor": null,
  "fields": [],
  "related": [
   "page.automation.schedules",
   "inuse"
  ],
  "audience": "admin"
 },
 "page.automation.calendar": {
  "page": "/calendar",
  "anchor": null,
  "fields": [],
  "related": [
   "calendar.school"
  ],
  "audience": "admin"
 },
 "calendar.school": {
  "page": "/calendar",
  "anchor": null,
  "fields": [],
  "related": [
   "page.automation.calendar"
  ],
  "audience": "admin"
 },
 "groups.kind": {
  "page": "/groups",
  "anchor": null,
  "fields": [],
  "related": [
   "page.devices.groups"
  ],
  "audience": "admin"
 },
 "recording.where": {
  "page": "/recording",
  "anchor": "recording-entities",
  "fields": [],
  "related": [
   "page.energy.storage",
   "energy.screen"
  ],
  "audience": "admin"
 },
 "energy.screen": {
  "page": "/recording",
  "anchor": "energy-screen",
  "fields": [],
  "related": [
   "page.energy.storage"
  ],
  "audience": "admin"
 },
 "appliances.stages": {
  "page": "/quick",
  "anchor": "q-appliances",
  "fields": [],
  "related": [
   "appliances.calibration"
  ],
  "audience": "admin"
 },
 "appliances.calibration": {
  "page": "/quick",
  "anchor": null,
  "fields": [],
  "related": [
   "appliances.stages"
  ],
  "audience": "admin"
 },
 "page.devices.integrations": {
  "page": "/integration-guide",
  "anchor": null,
  "fields": [],
  "related": [
   "integrations.guide"
  ],
  "audience": "admin"
 },
 "integrations.guide": {
  "page": "/integration-guide",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.devices.modules": {
  "page": "/integrations",
  "anchor": null,
  "fields": [],
  "related": [
   "modules.switch",
   "modules.selfcheck"
  ],
  "audience": "admin"
 },
 "modules.switch": {
  "page": "/integrations",
  "anchor": null,
  "fields": [],
  "related": [
   "modules.selfcheck"
  ],
  "audience": "admin"
 },
 "modules.selfcheck": {
  "page": "/integrations",
  "anchor": null,
  "fields": [],
  "related": [
   "modules.switch"
  ],
  "audience": "admin"
 },
 "modules.upload": {
  "page": "/integrations",
  "anchor": null,
  "fields": [],
  "related": [
   "modules.selfcheck"
  ],
  "audience": "admin"
 },
 "modules.detail": {
  "page": "/integrations",
  "anchor": null,
  "fields": [],
  "related": [
   "modules.upload"
  ],
  "audience": "admin"
 },
 "page.system.tls": {
  "page": "/tls",
  "anchor": null,
  "fields": [],
  "related": [
   "push.https"
  ],
  "audience": "admin"
 },
 "page.system.external": {
  "page": "/external",
  "anchor": null,
  "fields": [],
  "related": [
   "page.system.tls"
  ],
  "audience": "admin"
 },
 "external.tunnel": {
  "page": "/external",
  "anchor": "ext-tunnel",
  "fields": [],
  "related": ["page.system.external", "page.system.tls"],
  "audience": "admin"
 },
 "page.devices.hue": {
  "page": "/hue",
  "anchor": null,
  "fields": [],
  "related": ["hue.pin", "hue.pairing"],
  "audience": "admin"
 },
 "hue.pin": {
  "page": "/hue",
  "anchor": null,
  "fields": [],
  "related": ["page.devices.hue"],
  "audience": "admin"
 },
 "hue.pairing": {
  "page": "/hue",
  "anchor": null,
  "fields": [],
  "related": ["page.devices.hue"],
  "audience": "admin"
 },
 "page.automation.lighting": {
  "page": "/lighting",
  "anchor": null,
  "fields": [],
  "related": ["lighting.how","lighting.dark","lighting.motion","lighting.curfew","lighting.events","page.automation.quick"],
  "audience": "admin"
 },
 "lighting.how": {
  "page": "/lighting",
  "anchor": null,
  "fields": [],
  "related": ["lighting.dark","lighting.motion"],
  "audience": "admin"
 },
 "lighting.dark": {
  "page": "/lighting",
  "anchor": null,
  "fields": [],
  "related": ["lighting.how"],
  "audience": "admin"
 },
 "lighting.motion": {
  "page": "/lighting",
  "anchor": null,
  "fields": [],
  "related": ["lighting.curfew"],
  "audience": "admin"
 },
 "lighting.curfew": {
  "page": "/lighting",
  "anchor": null,
  "fields": [],
  "related": ["lighting.motion"],
  "audience": "admin"
 },
 "lighting.events": {
  "page": "/lighting",
  "anchor": null,
  "fields": [],
  "related": ["lighting.how"],
  "audience": "admin"
 },
 "page.climate.sunvent": {
  "page": "/sunvent",
  "anchor": null,
  "fields": [],
  "related": ["sunvent.stages", "sunvent.rules", "sunvent.vent", "page.climate.ventilation"],
  "audience": "admin"
 },
 "page.climate.ventilation": {
  "page": "/ventilation",
  "anchor": null,
  "fields": [],
  "related": ["sunvent.vent", "sunvent.ventRules", "sunvent.sim"],
  "audience": "admin"
 },
 "sunvent.stages": {
  "page": "/sunvent",
  "anchor": null,
  "fields": [],
  "related": ["sunvent.rules"],
  "audience": "admin"
 },
 "sunvent.rules": {
  "page": "/sunvent",
  "anchor": null,
  "fields": [],
  "related": ["sunvent.stages"],
  "audience": "admin"
 },
 "sunvent.vent": {
  "page": "/sunvent",
  "anchor": null,
  "fields": [],
  "related": ["sunvent.ventRules", "sunvent.sim", "sunvent.stages"],
  "audience": "admin"
 },
 "sunvent.ventRules": {
  "page": "/sunvent",
  "anchor": null,
  "fields": [],
  "related": ["sunvent.vent", "sunvent.sim"],
  "audience": "admin"
 },
 "sunvent.log": {
  "page": "/sunvent",
  "anchor": null,
  "fields": [],
  "related": ["sunvent.stages", "page.home.log"],
  "audience": "admin"
 },
 "sunvent.sim": {
  "page": "/sunvent",
  "anchor": null,
  "fields": [],
  "related": ["sunvent.stages", "sunvent.vent", "sunvent.log"],
  "audience": "admin"
 },
 "page.automation.keys": {
  "page": "/keys",
  "anchor": null,
  "fields": [],
  "related": ["page.automation.rules", "page.automation.lighting"],
  "audience": "admin"
 },
 "keys.live": {
  "page": "/keys",
  "anchor": null,
  "fields": [],
  "related": ["page.automation.keys"],
  "audience": "admin"
 },
 "keys.devices": {
  "page": "/keys",
  "anchor": null,
  "fields": [],
  "related": ["page.automation.keys", "page.automation.rules"],
  "audience": "admin"
 },
 "page.energy.costs": {
  "page": "/energy-costs",
  "anchor": null,
  "fields": [],
  "related": [
   "costs.consumers",
   "costs.tariffs",
   "costs.import",
   "costs.spot",
   "costs.pool",
   "costs.compare"
  ],
  "audience": "admin"
 },
 "costs.consumers": {
  "page": "/tariffs",
  "anchor": "c-consumers",
  "fields": [],
  "related": [
   "page.energy.costs"
  ],
  "audience": "admin"
 },
 "costs.tariffs": {
  "page": "/tariffs",
  "anchor": "c-tariffs",
  "fields": [],
  "related": [
   "page.energy.costs"
  ],
  "audience": "admin"
 },
 "costs.import": {
  "page": "/tariffs",
  "anchor": "c-import",
  "fields": [],
  "related": [
   "page.energy.costs"
  ],
  "audience": "admin"
 },
 "costs.pool": {
  "page": "/tariffs",
  "anchor": "c-pool",
  "fields": [],
  "related": [
   "page.energy.costs"
  ],
  "audience": "admin"
 },
 "costs.compare": {
  "page": "/tariffs",
  "anchor": "c-compare",
  "fields": [],
  "related": [
   "page.energy.costs"
  ],
  "audience": "admin"
 },
 "costs.spot": {
  "page": "/tariffs",
  "anchor": "c-spot",
  "fields": [],
  "related": [
   "page.energy.costs"
  ],
  "audience": "admin"
 },
 "page.home.dashboards": {
  "page": "/dashboards/energy",
  "anchor": null,
  "fields": [],
  "related": ["dboard.flow", "dboard.costs", "dboard.record", "dboard.weather", "dboard.climate", "dboard.manager", "dboard.managerCons"],
  "audience": "admin"
 },
 "dboard.flow": {
  "page": "/dashboards/energy",
  "anchor": null,
  "fields": [],
  "related": ["page.home.dashboards"],
  "audience": "admin"
 },
 "dboard.costs": {
  "page": "/dashboards/energy",
  "anchor": null,
  "fields": [],
  "related": ["page.home.dashboards"],
  "audience": "admin"
 },
 "dboard.weather": {
  "page": "/dashboards/weather",
  "anchor": null,
  "fields": [],
  "related": ["page.home.dashboards"],
  "audience": "admin"
 },
 "dboard.climate": {
  "page": "/dashboards/climate",
  "anchor": null,
  "fields": [],
  "related": ["page.home.dashboards"],
  "audience": "admin"
 },
 "dboard.manager": {
  "page": "/dashboards/manager",
  "anchor": null,
  "fields": [],
  "related": ["page.home.dashboards"],
  "audience": "admin"
 },
 "dboard.managerCons": {
  "page": "/dashboards/manager",
  "anchor": null,
  "fields": [],
  "related": ["dboard.manager"],
  "audience": "admin"
 },
 "dboard.record": {
  "page": "/dashboards/energy",
  "anchor": "d-rec",
  "fields": [],
  "related": ["page.home.dashboards"],
  "audience": "admin"
 },
 "dboard.bill": {
  "page": "/dashboards/costs",
  "anchor": null,
  "fields": [],
  "related": ["page.energy.dashboardsCosts"],
  "audience": "admin"
 },
 "costs.billing": {
  "page": "/tariffs",
  "anchor": "c-billing",
  "fields": [],
  "related": ["page.energy.dashboardsCosts"],
  "audience": "admin"
 },
 "costs.car": {
  "page": "/tariffs",
  "anchor": "c-car",
  "fields": [],
  "related": ["page.energy.dashboardsCosts"],
  "audience": "admin"
 },
 "page.energy.dashboardsCosts": {
  "page": "/dashboards/costs",
  "anchor": null,
  "fields": [],
  "related": ["dboard.bill", "costs.billing"],
  "audience": "admin"
 },
 "page.house.tariffs": {
  "page": "/tariffs",
  "anchor": null,
  "fields": [],
  "related": ["costs.consumers", "costs.tariffs", "costs.import", "costs.pool", "costs.compare", "costs.spot", "costs.billing", "page.energy.costs"],
  "audience": "admin"
 },
 "page.house.overview": {
  "page": "/house",
  "anchor": null,
  "fields": [],
  "related": [],
  "audience": "admin"
 },
 "page.energy.dashboardsEnergy": {
  "page": "/dashboards/energy",
  "anchor": null,
  "fields": [],
  "related": ["page.home.dashboards", "dboard.flow", "dboard.costs"],
  "audience": "admin"
 },
 "page.energy.dashboardsClimate": {
  "page": "/dashboards/climate",
  "anchor": null,
  "fields": [],
  "related": ["page.home.dashboards", "dboard.climate"],
  "audience": "admin"
 },
 "page.energy.dashboardsWeather": {
  "page": "/dashboards/weather",
  "anchor": null,
  "fields": [],
  "related": ["page.home.dashboards", "dboard.weather"],
  "audience": "admin"
 },
 "page.automation.manager": {
  "page": "/dashboards/manager",
  "anchor": null,
  "fields": [],
  "related": ["dboard.manager", "dboard.managerCons"],
  "audience": "admin"
 }
};

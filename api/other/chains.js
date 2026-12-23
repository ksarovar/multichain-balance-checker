"use strict";
const { withHandler, handleOtherChains } = require("../../lib/handlers");
module.exports = withHandler("GET", handleOtherChains);

"use strict";
const { withHandler, handleChains } = require("../lib/handlers");
module.exports = withHandler("GET", handleChains);

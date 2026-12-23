"use strict";
const { withHandler, handleBalances } = require("../lib/handlers");
module.exports = withHandler("POST", handleBalances);

"use strict";
const { withHandler, handleResolve } = require("../lib/handlers");
module.exports = withHandler("POST", handleResolve);

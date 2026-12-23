"use strict";
const { withHandler, handleOtherBalances } = require("../../lib/handlers");
module.exports = withHandler("POST", handleOtherBalances);

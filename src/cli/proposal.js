'use strict';

const { parseDate } = require('../core/date-utils');

function proposal({ title, date, time = '', reminder = 0 }) {
  if (typeof title !== 'string' || !title.trim()) {
    throw new Error('请输入日程标题');
  }
  if (typeof date !== 'string' || !parseDate(date)) throw new Error('请提供有效日期 YYYY-MM-DD');
  if (typeof time !== 'string' || (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    throw new Error('请使用 24 小时制 HH:MM');
  }
  if (!Number.isInteger(reminder) || reminder < 0 || reminder > 1440 || (!time && reminder)) {
    throw new Error('提前提醒须为 0 至 1440 分钟，提前提醒需要具体时间');
  }
  return { event: title.trim(), date, time, reminderAdvanceMinutes: reminder };
}

module.exports = { proposal };

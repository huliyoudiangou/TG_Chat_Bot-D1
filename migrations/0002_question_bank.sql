-- 问答题库表 + 内置 50 道题（本迁移只执行一次；之后管理员清空题库不会重新自动灌入）
CREATE TABLE IF NOT EXISTS question_bank (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  answer TEXT NOT NULL
);

INSERT INTO question_bank (question, answer) SELECT '2 + 3 = ?（请回复数字）', '5' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '2 + 3 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '4 + 7 = ?（请回复数字）', '11' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '4 + 7 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '9 - 2 = ?（请回复数字）', '7' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '9 - 2 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '6 + 8 = ?（请回复数字）', '14' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '6 + 8 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '15 - 5 = ?（请回复数字）', '10' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '15 - 5 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '3 × 3 = ?（只填数字）', '9' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '3 × 3 = ?（只填数字）');
INSERT INTO question_bank (question, answer) SELECT '4 × 5 = ?（只填数字）', '20' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '4 × 5 = ?（只填数字）');
INSERT INTO question_bank (question, answer) SELECT '2 × 6 = ?（只填数字）', '12' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '2 × 6 = ?（只填数字）');
INSERT INTO question_bank (question, answer) SELECT '18 ÷ 3 = ?（请回复数字）', '6' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '18 ÷ 3 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '16 ÷ 2 = ?（请回复数字）', '8' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '16 ÷ 2 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '7 + 8 = ?（请回复数字）', '15' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '7 + 8 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '20 - 9 = ?（请回复数字）', '11' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '20 - 9 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '6 × 2 + 1 = ?（请回复数字）', '13' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '6 × 2 + 1 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '5 + 4 - 2 = ?（请回复数字）', '7' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '5 + 4 - 2 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '10 + 10 - 3 = ?（请回复数字）', '17' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '10 + 10 - 3 = ?（请回复数字）');
INSERT INTO question_bank (question, answer) SELECT '一周有几天？请回复阿拉伯数字', '7' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '一周有几天？请回复阿拉伯数字');
INSERT INTO question_bank (question, answer) SELECT '一年有多少个月？请回复数字', '12' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '一年有多少个月？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '一天有多少个小时？请回复数字', '24' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '一天有多少个小时？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '一小时有多少分钟？请回复数字', '60' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '一小时有多少分钟？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '一分钟有多少秒？请回复数字', '60' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '一分钟有多少秒？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '1 米等于多少厘米？请回复数字', '100' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '1 米等于多少厘米？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '1 千克等于多少克？请回复数字', '1000' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '1 千克等于多少克？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '3 的平方等于多少？（3×3，只填数字）', '9' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '3 的平方等于多少？（3×3，只填数字）');
INSERT INTO question_bank (question, answer) SELECT '2 的 3 次方（2×2×2）等于多少？只填数字', '8' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '2 的 3 次方（2×2×2）等于多少？只填数字');
INSERT INTO question_bank (question, answer) SELECT '0.5 加上 0.5 等于多少？（只填数字）', '1' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '0.5 加上 0.5 等于多少？（只填数字）');
INSERT INTO question_bank (question, answer) SELECT '比 15 大 7 的数字是多少？请回复数字', '22' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '比 15 大 7 的数字是多少？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '20 的一半是多少？只填数字', '10' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '20 的一半是多少？只填数字');
INSERT INTO question_bank (question, answer) SELECT '100 减去 37 等于多少？请回复数字', '63' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '100 减去 37 等于多少？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '三角形有几条边？请回复数字', '3' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '三角形有几条边？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '正方形有几个角？请回复数字', '4' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '正方形有几个角？请回复数字');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"太阳从哪边升起？","options":["东边","南边","西边","北边"]}', '东边' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"太阳从哪边升起？","options":["东边","南边","西边","北边"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"彩虹通常有几种颜色？","options":["五种","六种","七种","八种"]}', '七种' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"彩虹通常有几种颜色？","options":["五种","六种","七种","八种"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪个是可以用来即时通讯的软件？","options":["Telegram","Word","Excel","记事本"]}', 'Telegram' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪个是可以用来即时通讯的软件？","options":["Telegram","Word","Excel","记事本"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"水在常温下是什么状态？","options":["液体","固体","气体"]}', '液体' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"水在常温下是什么状态？","options":["液体","固体","气体"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"冰融化后会变成什么？","options":["水","石头","沙子"]}', '水' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"冰融化后会变成什么？","options":["水","石头","沙子"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪个动物会飞？","options":["麻雀","企鹅","猫","狗"]}', '麻雀' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪个动物会飞？","options":["麻雀","企鹅","猫","狗"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪个是水果？","options":["苹果","胡萝卜","土豆","洋葱"]}', '苹果' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪个是水果？","options":["苹果","胡萝卜","土豆","洋葱"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"十字路口红灯亮时应该怎么做？","options":["停车等待","加速通过","倒车"]}', '停车等待' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"十字路口红灯亮时应该怎么做？","options":["停车等待","加速通过","倒车"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"地球围绕什么天体公转？","options":["太阳","月球","北极星"]}', '太阳' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"地球围绕什么天体公转？","options":["太阳","月球","北极星"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪个动物属于哺乳动物？","options":["鲸鱼","鲨鱼","鲫鱼"]}', '鲸鱼' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪个动物属于哺乳动物？","options":["鲸鱼","鲨鱼","鲫鱼"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪个数字是偶数？","options":["13","17","22","29"]}', '22' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪个数字是偶数？","options":["13","17","22","29"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪个数字是奇数？","options":["10","12","15","20"]}', '15' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪个数字是奇数？","options":["10","12","15","20"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"中国的首都是哪座城市？","options":["北京","上海","广州","深圳"]}', '北京' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"中国的首都是哪座城市？","options":["北京","上海","广州","深圳"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"一年通常有几个季节？","options":["两个","三个","四个","五个"]}', '四个' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"一年通常有几个季节？","options":["两个","三个","四个","五个"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪种动物生活在水里并用鳃呼吸？","options":["金鱼","兔子","小鸟","老虎"]}', '金鱼' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪种动物生活在水里并用鳃呼吸？","options":["金鱼","兔子","小鸟","老虎"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪个是可以用来写字的文具？","options":["铅笔","扳手","剪刀","锤子"]}', '铅笔' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪个是可以用来写字的文具？","options":["铅笔","扳手","剪刀","锤子"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"正方体一共有几个面？","options":["4 个","6 个","8 个","12 个"]}', '6 个' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"正方体一共有几个面？","options":["4 个","6 个","8 个","12 个"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"键盘上的空格键英文通常叫什么？","options":["Space","Enter","Shift","Esc"]}', 'Space' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"键盘上的空格键英文通常叫什么？","options":["Space","Enter","Shift","Esc"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"下面哪个方向与“北”相对？","options":["东","南","西","中"]}', '南' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"下面哪个方向与“北”相对？","options":["东","南","西","中"]}');
INSERT INTO question_bank (question, answer) SELECT '{"type":"select","text":"如果遇到着火险情，应该拨打哪个火警电话？","options":["110","119","120","114"]}', '119' WHERE NOT EXISTS (SELECT 1 FROM question_bank WHERE question = '{"type":"select","text":"如果遇到着火险情，应该拨打哪个火警电话？","options":["110","119","120","114"]}');

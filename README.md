# 循环运输底架的维修押金与现场部件认领

## 现场资料

kits 给架体和可拆位置。racks 的 presence 只说明有物，identified 表示物理扫描，boot 为工位独立代次。work 的 taken 和 installed 表示真实接手或补装。fees 的 frozen 描述已支付押金范围，返还要求见 contractScope。表内金额为演练单位。

transactions 中同一个部件的实际交付、返修和另一次安装从真实入件前后确定。费用的押金范围以合约标的为准，资料没有将部件费摊到其他客户。

## 本地终端

使用 Node.js 24，所有设备、工位及订单标识均为合成数据。启动将监听回环地址的临时端口，并输出含 port 的 JSON。需要固定本地端口时使用第二个参数。多个终端可以分别启动，可从下列现场资料拆分出各自所需的数据流。

    node tools/station.mjs inputs.json
    npm test

本地通讯使用 TCP 和逐行 UTF-8 JSON。按流名读取的请求包含 op=read、stream、cursor、size。游标是从 0 开始的数组位置，页长取 1 至 100。替身回复 kind=page、stream、next、end、records。一页读取未推进其他连接，游标不是业务时间。

送入替身的指令包含 op=submit、id 和 data。终端把收到的内容写到自己的标准输出，并回 kind=receipt 及原 id。收讫仅表示消息抵达终端，业务行为及设备结果由对应来件证明。

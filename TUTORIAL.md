# v8-mini-node 教材:从代码看 V8 嵌入是怎么回事,兼与 QML/QV4 对比

本文档逐段拆解 `src/main.cc` 的真实代码,解释每一行"为什么这么写",
并在最后用真实代码(Oak 项目里的 `qml-app`)把 V8 手动注册的方式和
QML 的反射(moc)方式并排比较。

前置说明:本项目"能跑"这件事本身,以及为什么放弃 CMake 改用 GN、
用自己编译的 libuv 而不是 Homebrew 版本,这些构建系统层面的坑
`README.md` 已经详细记录,本文档不重复,只讲**代码设计**。

---

## 第一部分:V8 嵌入的四个基础概念

在读代码之前,必须先分清这四个东西,它们是贯穿全文件的骨架:

### 1. Isolate —— 一整个独立的 JS 堆

```cpp
v8::Isolate* isolate = v8::Isolate::New(create_params);
```

一个 `Isolate` 就是"一个完全独立的 JS 运行环境"——自己的堆、自己的
垃圾回收器、自己的一切。本项目从头到尾只创建了**一个** Isolate(main
进程一个,和真实 Node 一样)。Oak 的 `vm.Context` 沙箱不是新开
Isolate,而是在**同一个** Isolate 里开多个 Context(见下条)——这也是
为什么 vm.Context 隔离得没有真正跨进程/跨 Isolate 隔离那么彻底。

### 2. Context —— 一份独立的全局对象

```cpp
v8::Local<v8::Context> context = v8::Context::New(isolate, nullptr, global);
```

同一个 Isolate 里可以建很多个 Context,每个 Context 有自己独立的
`globalThis`——这正是 Oak 的 `runtime/loader.js` 里 `vm.createContext()`
在底层做的事。本项目目前只用了一个 Context,但结构上跟 Oak 要开
多个 driver 沙箱是完全一样的机制,只是我们没有像 Oak 那样每个实例
都 `vm.createContext()` 一次。

### 3. HandleScope / Local vs Global —— V8 的内存管理边界

这是整个文件里最容易看错的部分,必须讲透:

```cpp
v8::Local<v8::Value> x = ...;   // 只在当前 HandleScope 内有效
v8::Global<v8::Value> y;        // 可以活得比任何 HandleScope 都久
y.Reset(isolate, x);            // 把一个 Local "升级" 成 Global
```

- **`Local<T>`**:轻量级句柄,生命周期严格绑定当前的 `HandleScope`。
  `HandleScope` 一销毁(比如函数返回),里面创建的所有 `Local` 全部
  失效——这是 V8 让垃圾回收器知道"这些对象还有谁在用"的机制,不是
  普通指针。
- **`Global<T>`**:可以跨越任意多个 `HandleScope`、活得跟你需要的一样
  久的句柄。本项目里 `HostState::context` 就必须是 `Global<Context>`,
  不能是 `Local`——因为它要活到程序快结束、经过成百上千次
  libuv 回调之后。

代码里对应的注释(`main.cc:39-42`):

```cpp
struct HostState {
  uv_loop_t* loop;
  v8::Global<v8::Context> context;  // Global, not Local - Locals don't
                                     // outlive the HandleScope they were
                                     // created in, and this needs to
                                     // outlive many.
  ...
```

**判断口诀**:一个 V8 句柄要不要用 `Global`,只看一个问题——"它需不需要
活过当前这个函数的 `HandleScope`?"。`setTimeout` 里存的 JS 回调函数
（`TimerHandle::callback`)也是 `Global<Function>`,原因一样:注册时的
那个 `HandleScope` 早就没了,等真正定时器触发时,`Local` 早失效了。

### 4. FunctionTemplate / ObjectTemplate —— 建 Context 之前的"蓝图"

```cpp
v8::Local<v8::ObjectTemplate> global = v8::ObjectTemplate::New(isolate);
global->Set(isolate, "print", v8::FunctionTemplate::New(isolate, Print));
v8::Local<v8::Context> context = v8::Context::New(isolate, nullptr, global);
```

`Template` 系列是"还没实例化的对象/函数"——`FunctionTemplate` 描述
"调用这个 JS 函数时该跑哪个 C++ 函数",`ObjectTemplate` 描述"这个对象
上有哪些属性"。**必须在 `Context::New()` 之前建好**,因为 `global`
参数就是用来当这个 Context 的全局对象原型的——这也是为什么 Oak 的
`loader.js` 也是先拼好 `sandbox` 对象,再 `vm.createContext(sandbox)`,
顺序完全对应。

### 5. Context 究竟是什么,和 Isolate、C++ 函数绑定的完整链路

前四条概念单独看都不难,但真正容易搞混的是"这几个东西到底是什么关系"。
这一节把它们串成一条完整的链路。

**Context 不是"数据",是 `globalThis` 本身。** 你在 JS 里天天用的
`globalThis`(浏览器里是 `window`,Node 里是 `global`),从 C++ 这边看,
就是 `context->Global()` 拿到的那个真实对象——代码里能直接证实:

```cpp
fn->Call(context, context->Global(), argc, argv);  // main.cc 的 CallJS
```

`context->Global()` 拿到的,就是 JS 代码里那个 `globalThis`,不是什么
藏在 Context 内部的隐藏数据。

**Context 和 Isolate 的绑定是结构性的,不是一个指针字段。** `Context::New(isolate, ...)`
执行的那一刻,Context 就在这个 `isolate` 的堆上被分配出来——不同
Isolate 的堆是完全独立、互不重叠的两块内存,所以"这个 Context 属于哪个
Isolate"根本不需要额外记一笔,它天生就长在那块地基上。反过来,
`v8::Context` 也提供 `GetIsolate()` 方法可以直接问回去;而
`Global<Context>` 每次要取出来用都得 `state->context.Get(isolate)`——
**两头都离不开 isolate**,说明这不是一根可以指错、可以丢失的绳子,是
诞生时就焊死的归属关系。

**C++ 函数"属于"哪个 Context,靠的也不是一个标签字段,而是对象内部
的原型链指针。** 每个 Context 造出来的时候,会现造一整套自己专属的
内置对象(自己的 `Object.prototype`、`Function.prototype`……),我们
挂上去的函数,其原型链根就指向**这一份**而不是另一个 Context 的那份
——这也是为什么两个不同 Context 里各自的 `print`,即使背后是同一个
C++ 函数指针,也是内存里两个不同的 `v8::Function` 对象。

**真实操作顺序**(以本项目 `main()` 为例,34 个 C++ 函数、37 处绑定):

```
Isolate（一整个独立的 JS 堆 + GC）
  │
  ├─① ObjectTemplate（图纸，此刻 Context 还不存在）
  │    global->Set("print", FunctionTemplate::New(isolate, Print))
  │    global->Set("_tcpListen", ...)
  │    ... 共 34 个 C++ 函数，只需要 isolate，不需要 context
  │
  ├─② Context::New(isolate, nullptr, global)
  │    图纸被“焊”进新造的 Context —— 34 个函数从“图纸”
  │    变成 globalThis 上真实、可调用的属性
  │
  ├─③ process.cwd()/process.exit()（Context 已存在，现挂函数的
  │    唯一真实案例）：FunctionTemplate::New(isolate, ProcessCwd)
  │    ->GetFunction(context)，再 Set 到 process 对象上
  │
  ├─④ state.context.Reset(isolate, context)
  │    Local 升级成 Global —— 纯粹是内存生命周期管理，
  │    和“归属哪个 Isolate”无关
  │
  ├─⑤ isolate->SetData(0, &state)
  │    存路标 —— 给以后 libuv 回调用来找回 Context，
  │    不是 V8 内部机制要求的步骤
  │
  ├─⑥ RunScript(...)：同步跑完 prelude.js + 用户脚本
  │
  └─⑦ uv_run(&loop, UV_RUN_DEFAULT)：事件循环接管，
       每次 libuv 回调触发时重新走一遍：
       loop->data 拿 isolate
         → isolate->GetData(0) 拿 HostState*
         → state->context.Get(isolate) 拿 Local<Context>
         → Isolate::Scope + HandleScope + Context::Scope
         → CallJS(...) 真正跳回 JS
```

**三个常见的想当然,对照这条链路逐一订正:**

1. ~~"Context 是绑定 C++ 函数需要的数据"~~——Context 不是数据,是
   `globalThis` 这个真实对象本身;真正的数据(所有 JS 对象)物理上
   放在 Isolate 的堆里,Context 决定的是"这份数据算谁的、能被谁的
   `globalThis` 看见"。
2. ~~"先造好 Context,再往里加函数"~~——主流程(34 个函数里 32 个)
   刚好反过来:先在图纸阶段挂好函数,`Context::New` 才把图纸一次性
   焊入。只有 `process.cwd`/`process.exit` 这 2 个是"Context 已存在、
   再现挂"的真实反例。
3. ~~"造完 Context 还要再把它加到 Isolate 上"~~——不需要,`Context::New`
   一步到位。`state.context.Reset(...)`/`isolate->SetData(...)` 是
   本项目自己为了"以后在 libuv 回调里找得回 Context"做的记账,不是
   V8 要求的额外步骤。

---

## 第二部分:main.cc 逐段精读

> **注意:这一部分讲的是项目早期的版本**——只有一个全局
> `tcp_server`/`on_connection`,还没有 `ListenServer`、没有
> `child_process`、没有 WebSocket/MQTT。选择保留这个早期版本作为
> 精读对象,是因为它更短、更适合先把"C 回调怎么安全跳回 JS"这个
> 核心机制讲透,不被后来的多 server 状态、子进程管道这些额外复杂度
> 分散注意力。**项目后来的演进——为什么单一全局状态不够用、又多踩了
> 哪些坑——见第四部分**,读完第二部分的基础机制后再看第四部分会更
> 容易懂"为什么要这样改"。

### 2.1 数据结构设计(`main.cc:24-50`)

```cpp
struct ClientConn {
  uv_tcp_t handle;
  int id;
};

struct HostState {
  uv_loop_t* loop;
  v8::Global<v8::Context> context;

  uv_tcp_t tcp_server;
  v8::Global<v8::Function> on_connection;
  v8::Global<v8::Function> on_data;
  v8::Global<v8::Function> on_close;
  std::map<int, ClientConn*> clients;
  int next_conn_id = 1;
};
```

`HostState` 是整个程序的"全局状态",通过 `isolate->SetData(0, &state)`
挂在 Isolate 上(`main.cc:400`)。**为什么不用真正的全局变量?**——因为
`Isolate::SetData`/`GetData` 是 V8 官方给嵌入者预留的、"从任何拿得到
Isolate 指针的地方都能找回自己状态"的标准机制。Node 自己的
`Environment*`(整个 Node 进程的运行时状态)就是这样挂在 Isolate 上的。

`ClientConn` 的设计有个经典 C 语言技巧:**第一个成员是 `uv_tcp_t`**。
这样 `ClientConn*` 和 `&ClientConn::handle` 的地址完全相同,libuv 只知道
`uv_tcp_t*`,但我们能安全地 `reinterpret_cast` 回 `ClientConn*` 拿到
额外的 `id` 字段(`main.cc:195`:`auto* client = reinterpret_cast<ClientConn*>(stream);`)。
这是 C 语言"通过结构体第一个字段模拟继承"的老手法,libuv 自己的源码
里到处都是,Node 的 C++ 绑定层也是这么干的。

### 2.2 `CallJS`:整个项目最关键的一个函数(`main.cc:61-72`)

```cpp
void CallJS(v8::Isolate* isolate, v8::Local<v8::Context> context,
            v8::Global<v8::Function>& callback, int argc,
            v8::Local<v8::Value> argv[]) {
  if (callback.IsEmpty()) return;

  v8::TryCatch try_catch(isolate);
  v8::Local<v8::Function> fn = callback.Get(isolate);
  if (fn->Call(context, context->Global(), argc, argv).IsEmpty()) {
    v8::String::Utf8Value error(isolate, try_catch.Exception());
    std::fprintf(stderr, "callback error: %s\n", *error ? *error : "?");
  }
}
```

这个函数看着简单,但它解决的是**整个"事件驱动 JS 引擎"的核心问题**:
**C 回调怎么安全地跳回 JS?**

`setTimeout`、TCP 的 `onData`/`onClose`,乃至真实 Node 里的每一个
异步回调(读文件完成、收到 HTTP 请求……),本质上都是"libuv/操作系统
在 JS 调用栈完全不存在的情况下,直接调用了一个 C 函数"。这个 C 函数
要把结果"喂"回 JS,必须自己重新搭一套 V8 的执行环境——这就是为什么
`CallJS` 要求调用者**先**开好 `Isolate::Scope`/`HandleScope`/
`Context::Scope`(注释里写得很清楚,`main.cc:52-60`)。

`fn->Call(context, context->Global(), argc, argv)` 这一行,其实
跟 JS 里 `fn.apply(globalThis, args)` 是同一件事,只是从 C++ 侧发起。
`TryCatch` 包住整个调用是因为 JS 回调里抛出的异常,不会变成 C++
异常——V8 有自己的一套异常机制,`TryCatch` 就是拦截 V8 异常用的。

### 2.3 `print()`:最简单的同步绑定(`main.cc:84-93`)

```cpp
void Print(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  for (int i = 0; i < args.Length(); i++) {
    v8::HandleScope handle_scope(isolate);
    if (i > 0) std::putchar(' ');
    v8::String::Utf8Value str(isolate, args[i]);
    std::fputs(*str ? *str : "<toString failed>", stdout);
  }
  std::putchar('\n');
}
```

任何暴露给 JS 的原生函数,签名都必须是
`void(const v8::FunctionCallbackInfo<v8::Value>&)`——这是 V8 规定的
调用约定,`FunctionTemplate::New` 只接受这个形状的函数指针。
`args.Length()`/`args[i]` 就是 JS 那边传进来的实参个数和值,
`args.GetIsolate()` 是 V8 给的"当前调用是哪个 Isolate 发起的"的快捷方式
（因为原生函数本身不知道自己在哪个 Isolate 里跑,除非从 `args` 里问)。

`v8::String::Utf8Value` 是把任意 JS 值转成 C 字符串的标准写法——它
内部调用了 JS 语义上的 `.toString()`(这也是为什么 `print(123)`、
`print({a:1})` 都能正常工作,不只是字符串)。

注意每次循环内部都开了一个新的 `HandleScope`(`main.cc:87`)——这是
纯粹的卫生习惯:`print` 可能被调用几万次(在一个长跑的循环里),如果
不给每次的 `Utf8Value` 及时收尾,句柄会在最外层的 `HandleScope` 里
一直堆积,直到那个大 scope 关闭才释放。

### 2.4 `setTimeout` 与事件循环桥接(`main.cc:100-148`)

这是整个项目**从"能执行 JS"到"像个 Node"**的关键一步,拆成两半看:

**注册端(`SetTimeout`,同步执行,JS 调用它的那一刻立刻跑完)**:

```cpp
void SetTimeout(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> context = isolate->GetCurrentContext();

  if (args.Length() < 1 || !args[0]->IsFunction()) {
    isolate->ThrowError("setTimeout: first argument must be a function");
    return;
  }
  double ms = 0;
  if (args.Length() >= 2) {
    ms = args[1]->NumberValue(context).FromMaybe(0);
  }

  auto* state = static_cast<HostState*>(isolate->GetData(0));
  auto* handle = new TimerHandle();
  handle->callback.Reset(isolate, args[0].As<v8::Function>());
  handle->uv_timer.data = handle;

  uv_timer_init(state->loop, &handle->uv_timer);
  uv_timer_start(&handle->uv_timer, OnTimerFired,
                 static_cast<uint64_t>(ms < 0 ? 0 : ms), 0);
}
```

注意 `TimerHandle` 是 `new` 出来的,不是栈上的局部变量——`main.cc:74-78`
的注释解释了原因:`SetTimeout` 这个函数**执行完就返回了**,但
`uv_timer_t` 必须在真正触发之前一直"活着"、地址不能变(libuv 内部
存的是指针,不是值拷贝)。如果放在栈上,`SetTimeout` 一返回,这块
内存就没了,后面 `OnTimerFired` 一访问就是野指针。

**触发端(`OnTimerFired`,libuv 事件循环转到这一刻才跑,和 JS 调用栈
完全没关系)**:

```cpp
void OnTimerFired(uv_timer_t* uv_timer) {
  auto* handle = reinterpret_cast<TimerHandle*>(uv_timer->data);
  v8::Isolate* isolate = static_cast<v8::Isolate*>(uv_timer->loop->data);
  auto* state = static_cast<HostState*>(isolate->GetData(0));

  v8::Isolate::Scope isolate_scope(isolate);
  v8::HandleScope handle_scope(isolate);
  v8::Local<v8::Context> context = state->context.Get(isolate);
  v8::Context::Scope context_scope(context);
  CallJS(isolate, context, handle->callback, 0, nullptr);

  uv_close(reinterpret_cast<uv_handle_t*>(uv_timer), [](uv_handle_t* h) {
    auto* handle = reinterpret_cast<TimerHandle*>(h);
    handle->callback.Reset();
    delete handle;
  });
}
```

三行 `->Scope` 是"重新进入 V8"的标准三件套,一个都不能少:

1. `Isolate::Scope`:告诉 V8"接下来这段代码是在这个 Isolate 上跑的"
   （线程局部存储层面的"当前 Isolate")。
2. `HandleScope`:给接下来创建的所有 `Local` 一个归属的作用域。
3. `Context::Scope`:告诉 V8"接下来跑的 JS 代码,`globalThis` 用哪个
   Context 的"。

`uv_timer->loop->data` 这个链路(`main.cc:376`:`loop.data = isolate;`)
就是"libuv 回调怎么找回 Isolate 指针"的答案——libuv 的回调函数签名
里只给你 `uv_timer_t*`,不知道 V8 的任何东西,所以必须自己在某个
libuv 结构体上"挂"一份指回 Isolate 的路,`loop->data` 就是这条路。

`uv_close` 之所以要传一个回调,而不是直接 `delete handle`,是因为
**`uv_close` 本身是异步的**——它只是告诉 libuv"下次事件循环转到时
把这个 handle 关掉",真正的清理发生在下一轮循环,不是当场。如果当场
`delete`,libuv 内部还留着的指针就成了野指针。

### 2.5 TCP:一个真正的网络服务器(`main.cc:150-325`)

这一节比 `setTimeout` 复杂,因为多了"一个服务器、多个客户端"的生命周期
管理,但用的是同一套"注册端 + 触发端 + Scope 三件套"的模式,重复了三次:

```
tcpListen(port, onConn)  ──注册──►  uv_listen(..., OnNewConnection)
                                            │
                                     新连接进来时触发
                                            ▼
                                    OnNewConnection ──CallJS──► JS 的 onConn(id)
                                            │
                                    uv_read_start(..., OnRead)
                                            │
                                     每次收到数据触发
                                            ▼
                                       OnRead ──CallJS──► JS 的 onData(id, data)
                                            │
                                    (nread < 0，对方断开)
                                            ▼
                                    CloseClient ──CallJS──► JS 的 onClose(id)
```

**为什么用"整数 id + 全局回调"而不是"每个连接是一个 JS 对象"？**
（`main.cc:150-161` 的注释解释了这一点)真正符合 V8 embedder 惯例的
做法是把每个 `ClientConn` 包装成一个真正的 JS 对象(用
`FunctionTemplate::InstanceTemplate` + `SetInternalFieldCount(1)` +
`Wrap`/`Unwrap`,让 JS 侧 `conn.write(data)` 能调用回 C++)。这是一个
独立的新概念(教怎么把 C++ 对象包成 JS 对象),本教材选择先不引入,
沿用我们之前对比 RTI 时已经很熟悉的**Handle 风格**
（见 `devtools/rti-mock/runtime.js` 里 `TCP`/`HTTP` 对象的
`rxfunc(data, handle)` 设计)——少一个新概念,先把"C 回调怎么跳回 JS"
这件事吃透。

**`TcpListen`(注册监听,`main.cc:250-275`)**:

```cpp
void TcpListen(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> context = isolate->GetCurrentContext();
  auto* state = static_cast<HostState*>(isolate->GetData(0));

  if (args.Length() < 1 || !args[0]->IsNumber()) {
    isolate->ThrowError("tcpListen: first argument must be a port number");
    return;
  }
  int port = args[0]->Int32Value(context).FromMaybe(0);
  if (args.Length() >= 2 && args[1]->IsFunction()) {
    state->on_connection.Reset(isolate, args[1].As<v8::Function>());
  }

  uv_tcp_init(state->loop, &state->tcp_server);
  struct sockaddr_in addr;
  uv_ip4_addr("0.0.0.0", port, &addr);
  uv_tcp_bind(&state->tcp_server, reinterpret_cast<const sockaddr*>(&addr), 0);
  int r = uv_listen(reinterpret_cast<uv_stream_t*>(&state->tcp_server), 128,
                     OnNewConnection);
  if (r) {
    isolate->ThrowError(v8::String::NewFromUtf8(
        isolate, (std::string("tcpListen: ") + uv_strerror(r)).c_str())
        .ToLocalChecked());
  }
}
```

四个 libuv 调用是标准 TCP 服务器四步走:`uv_tcp_init`(创建 socket)→
`uv_tcp_bind`(绑定端口)→ `uv_listen`(开始监听,`128` 是 backlog 队列
长度)。JS 那边传进来的"新连接回调"直接存进 `state->on_connection`
（一个 `Global<Function>`),不是立刻调用——真正调用要等
`OnNewConnection` 这个 C 回调被 libuv 触发。

**`OnNewConnection`(新连接触发,`main.cc:221-248`)**:

```cpp
void OnNewConnection(uv_stream_t* server, int status) {
  auto* isolate = static_cast<v8::Isolate*>(server->loop->data);
  auto* state = static_cast<HostState*>(isolate->GetData(0));
  if (status < 0) {
    std::fprintf(stderr, "tcpListen: accept failed: %s\n", uv_strerror(status));
    return;
  }

  auto* client = new ClientConn();
  client->id = state->next_conn_id++;
  uv_tcp_init(state->loop, &client->handle);

  if (uv_accept(server, reinterpret_cast<uv_stream_t*>(&client->handle)) != 0) {
    uv_close(reinterpret_cast<uv_handle_t*>(&client->handle),
             [](uv_handle_t* h) { delete reinterpret_cast<ClientConn*>(h); });
    return;
  }
  state->clients[client->id] = client;
  uv_read_start(reinterpret_cast<uv_stream_t*>(&client->handle), AllocBuffer,
                OnRead);

  v8::Isolate::Scope isolate_scope(isolate);
  v8::HandleScope handle_scope(isolate);
  v8::Local<v8::Context> context = state->context.Get(isolate);
  v8::Context::Scope context_scope(context);
  v8::Local<v8::Value> argv[] = {v8::Integer::New(isolate, client->id)};
  CallJS(isolate, context, state->on_connection, 1, argv);
}
```

新连接的 `id` 就是 `next_conn_id++`——一个简单的自增计数器,`main.cc:49`
初始化为 `1`。`state->clients[client->id] = client;` 把新连接存进
`std::map`,这样以后 `tcpWrite(id, data)` 才能凭一个整数找回真正的
`uv_tcp_t`。`uv_accept` 是把"有一个待接受的连接"真正接受下来,创建
出这次连接专属的 socket(跟监听 socket 是两个不同的 socket——这也是
为什么要 `uv_tcp_init` 一个新的 `client->handle`)。

**`OnRead`(收到数据,`main.cc:194-219`)**:

```cpp
void OnRead(uv_stream_t* stream, ssize_t nread, const uv_buf_t* buf) {
  auto* client = reinterpret_cast<ClientConn*>(stream);

  if (nread > 0) {
    auto* isolate = static_cast<v8::Isolate*>(stream->loop->data);
    auto* state = static_cast<HostState*>(isolate->GetData(0));

    v8::Isolate::Scope isolate_scope(isolate);
    v8::HandleScope handle_scope(isolate);
    v8::Local<v8::Context> context = state->context.Get(isolate);
    v8::Context::Scope context_scope(context);

    v8::Local<v8::Value> argv[] = {
        v8::Integer::New(isolate, client->id),
        v8::String::NewFromUtf8(isolate, buf->base,
                                 v8::NewStringType::kNormal,
                                 static_cast<int>(nread))
            .ToLocalChecked(),
    };
    CallJS(isolate, context, state->on_data, 2, argv);
  } else if (nread < 0) {
    CloseClient(client);
  }

  delete[] buf->base;
}
```

`nread` 有三种可能:正数(真收到了这么多字节)、`0`(这次没数据,
不是错误,直接忽略)、负数(连接结束,不管是正常关闭还是出错,统一
走 `CloseClient`)——`main.cc:188-193` 的注释特意说明了这是"故意简化",
真实 Node 的 `net.Socket` 会把"对方正常关闭"（`'end'`)和"网络出错"
（`'error'`)分开报告,我们这里为了教学简单合并了。

`v8::String::NewFromUtf8(isolate, buf->base, kNormal, nread)` 特意
传了长度参数,而不是依赖 C 字符串的 `\0` 结尾——因为 TCP 传过来的是
**二进制数据**,中间完全可能真的含有字节值 `0`,用长度而不是找
`\0` 才是正确读法(这也是 Oak 自己的 `Connection` 类为什么把 socket
的 `"data"` 事件传成 `Buffer` 而不是字符串的同一个理由,前面聊 Oak
代码时讲过)。

**`AllocBuffer`(libuv 要求的配套回调,`main.cc:167-170`)**:

```cpp
void AllocBuffer(uv_handle_t*, size_t suggested_size, uv_buf_t* buf) {
  buf->base = new char[suggested_size];
  buf->len = suggested_size;
}
```

libuv 设计上不自己管理接收缓冲区——每次要读数据之前,都会回调这个
函数问"给我一块内存来装"。这是 libuv 一个特意的设计:把内存分配策略
完全交给嵌入者决定(可以用内存池、可以用固定大小缓冲区……),
本项目为了简单每次都 `new` 一块新的,用完在 `OnRead` 末尾
`delete[] buf->base;` 释放——不是最优的(真实场景通常会做缓冲池
复用),但逻辑最容易看懂。

**`CloseClient`(连接结束清理,`main.cc:172-186`)**:

```cpp
void CloseClient(ClientConn* client) {
  auto* isolate = static_cast<v8::Isolate*>(client->handle.loop->data);
  auto* state = static_cast<HostState*>(isolate->GetData(0));
  state->clients.erase(client->id);

  v8::Isolate::Scope isolate_scope(isolate);
  v8::HandleScope handle_scope(isolate);
  v8::Local<v8::Context> context = state->context.Get(isolate);
  v8::Context::Scope context_scope(context);
  v8::Local<v8::Value> argv[] = {v8::Integer::New(isolate, client->id)};
  CallJS(isolate, context, state->on_close, 1, argv);

  uv_close(reinterpret_cast<uv_handle_t*>(&client->handle),
           [](uv_handle_t* h) { delete reinterpret_cast<ClientConn*>(h); });
}
```

三件事按顺序做:先把这个连接从 `state->clients` 这张表里移除(不然
`tcpWrite` 后面还可能误写到一个已经关闭的连接上),再通知 JS
（`onClose(id)`),最后才真正 `uv_close` 关掉 socket、在关闭完成的
回调里 `delete` 掉这块内存。**顺序很重要**——如果先 `uv_close` 再
`erase`,中间如果 JS 回调里又调用了 `tcpWrite` 到同一个 id,就会写到
一个正在关闭中的 socket 上。

**`tcpWrite`(写数据,`main.cc:293-325`)**:

```cpp
struct WriteRequest {
  uv_write_t req;
  std::string data;
};

void OnWriteComplete(uv_write_t* req, int /*status*/) {
  delete reinterpret_cast<WriteRequest*>(req);
}

void TcpWrite(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  auto* state = static_cast<HostState*>(isolate->GetData(0));

  if (args.Length() < 2 || !args[0]->IsNumber()) {
    isolate->ThrowError("tcpWrite: usage is tcpWrite(id, data)");
    return;
  }
  int id = args[0]->Int32Value(isolate->GetCurrentContext()).FromMaybe(-1);
  auto it = state->clients.find(id);
  if (it == state->clients.end()) return;

  v8::String::Utf8Value data(isolate, args[1]);
  auto* wr = new WriteRequest();
  wr->data.assign(*data, data.length());
  uv_buf_t buf = uv_buf_init(const_cast<char*>(wr->data.data()),
                              static_cast<unsigned int>(wr->data.size()));
  uv_write(&wr->req, reinterpret_cast<uv_stream_t*>(&it->second->handle), &buf,
           1, OnWriteComplete);
}
```

跟 `TimerHandle` 一样的道理:`WriteRequest` 必须 `new` 在堆上,因为
**`uv_write` 是异步的**——`TcpWrite` 这个函数执行完立刻返回给 JS,
但实际把数据发到网卡上是之后的事,中间 `wr->data`（真正要发送的字节)
必须一直有效,直到 `OnWriteComplete` 确认发送完成才能释放。如果直接
用 `TcpWrite` 函数里的局部变量存数据,函数一返回这块内存就没了,
libuv 异步写的时候读到的就是垃圾数据。

`args[0]->Int32Value(...).FromMaybe(-1)` 这种写法在全文件反复出现——
V8 里几乎所有"从 JS 值转 C++ 值"的操作都返回 `v8::Maybe<T>`
（可能失败,比如传进来的根本不是数字),`.FromMaybe(默认值)` 是标准的
"转换失败就给个默认值,不让程序崩"写法。

### 2.6 `RunScript`:编译并执行一段 JS(`main.cc:327-352`)

```cpp
bool RunScript(v8::Isolate* isolate, v8::Local<v8::Context> context,
               const std::string& source) {
  v8::TryCatch try_catch(isolate);

  v8::Local<v8::String> src =
      v8::String::NewFromUtf8(isolate, source.c_str()).ToLocalChecked();
  v8::Local<v8::Script> script;
  if (!v8::Script::Compile(context, src).ToLocal(&script)) {
    v8::String::Utf8Value error(isolate, try_catch.Exception());
    std::fprintf(stderr, "compile error: %s\n", *error ? *error : "?");
    return false;
  }

  v8::Local<v8::Value> result;
  if (!script->Run(context).ToLocal(&result)) {
    v8::String::Utf8Value error(isolate, try_catch.Exception());
    std::fprintf(stderr, "runtime error: %s\n", *error ? *error : "?");
    return false;
  }

  if (!result->IsUndefined()) {
    v8::String::Utf8Value utf8(isolate, result);
    std::printf("=> %s\n", *utf8 ? *utf8 : "?");
  }
  return true;
}
```

`Script::Compile` 和 `script->Run` 是两个分开的步骤——**编译错误**
（语法错误,比如少个括号)和**运行时错误**（比如调用一个不存在的
函数)是两类完全不同的失败,分开 `try_catch` 更清楚地告诉用户是哪一类
问题。这两步合起来,其实就是 JS 里 `eval(source)` 在做的事——之前
聊过这一点:C++ 侧发起的"编译+执行一段字符串",跟 JS 代码自己调用
`eval()` 是同一种操作,只是发起方不同。

### 2.7 `main()`:启动顺序为什么这么排(`main.cc:356-426`)

```cpp
int main(int argc, char* argv[]) {
  ...
  v8::V8::InitializeICUDefaultLocation(argv[0]);
  v8::V8::InitializeExternalStartupData(argv[0]);
  std::unique_ptr<v8::Platform> platform = v8::platform::NewDefaultPlatform();
  v8::V8::InitializePlatform(platform.get());
  v8::V8::Initialize();

  uv_loop_t loop;
  uv_loop_init(&loop);

  v8::Isolate::CreateParams create_params;
  create_params.array_buffer_allocator =
      v8::ArrayBuffer::Allocator::NewDefaultAllocator();
  v8::Isolate* isolate = v8::Isolate::New(create_params);
  loop.data = isolate;

  {
    v8::Isolate::Scope isolate_scope(isolate);
    v8::HandleScope handle_scope(isolate);

    v8::Local<v8::ObjectTemplate> global = v8::ObjectTemplate::New(isolate);
    global->Set(isolate, "print", v8::FunctionTemplate::New(isolate, Print));
    global->Set(isolate, "setTimeout", v8::FunctionTemplate::New(isolate, SetTimeout));
    global->Set(isolate, "tcpListen", v8::FunctionTemplate::New(isolate, TcpListen));
    global->Set(isolate, "onTcpData", v8::FunctionTemplate::New(isolate, OnTcpData));
    global->Set(isolate, "onTcpClose", v8::FunctionTemplate::New(isolate, OnTcpClose));
    global->Set(isolate, "tcpWrite", v8::FunctionTemplate::New(isolate, TcpWrite));

    v8::Local<v8::Context> context = v8::Context::New(isolate, nullptr, global);

    HostState state;
    state.loop = &loop;
    state.context.Reset(isolate, context);
    isolate->SetData(0, &state);

    {
      v8::Context::Scope context_scope(context);
      RunScript(isolate, context, source);
    }

    uv_run(&loop, UV_RUN_DEFAULT);

    state.context.Reset();
  }

  isolate->Dispose();
  v8::V8::Dispose();
  v8::V8::DisposePlatform();
  delete create_params.array_buffer_allocator;
  uv_loop_close(&loop);
  return 0;
}
```

按执行顺序梳理这十几行在做什么,这是全项目"总纲":

1. **V8 进程级初始化**(`InitializeICU...`/`InitializePlatform`/
   `Initialize`)——只需要做一次,跟起多少个 Isolate 无关。
2. **建 libuv 的事件循环**——先于 Isolate 创建,因为 `loop.data = isolate;`
   需要在两者都存在之后才能连起来,但 `loop` 本身谁先建都行,这里
   选择先建。
3. **建 Isolate**——`ArrayBuffer::Allocator` 是 V8 要求嵌入者必须提供的
   （V8 自己不知道怎么分配普通内存,这个决定权也交给宿主)。
4. **`loop.data = isolate;`**——这一行是整个"libuv 回调怎么找回 V8"
   机制的起点,前面 `OnTimerFired`/`OnNewConnection`/`OnRead` 全靠这个。
5. **建 `global` 模板、注册所有原生函数**——必须在 `Context::New()`
   **之前**做完,因为它是当 Context 的"蓝图"用的。
6. **建 Context,把它存成 `Global` 塞进 `HostState`,再把 `HostState`
   挂上 Isolate**——这三步顺序也重要:`state.context.Reset(...)` 得先
   有 `context` 这个 `Local` 才能升级成 `Global`;`isolate->SetData`
   必须在 `RunScript` 之前,因为 `RunScript` 执行的 JS 代码里如果调用
   了 `setTimeout`,`SetTimeout` 函数内部立刻就要 `isolate->GetData(0)`。
7. **`RunScript` 跑一遍传进来的顶层脚本**——这一步是**同步**的,跑完
   为止,期间即使调用了 `setTimeout`/`tcpListen`,也只是"注册"，
   真正触发要等第 8 步。
8. **`uv_run(&loop, UV_RUN_DEFAULT)`**——**这才是整个项目"长得像
   Node"的关键一行**。真实 Node 进程执行完你的 `script.js` 顶层代码后,
   并不会立刻退出,而是转入事件循环,只要还有定时器/socket/文件
   操作没完成,就一直转,直到彻底没事可做才退出。这一行就是那个
   "一直转"的循环本身。
9. **收尾清理**——`state.context.Reset()` 先释放掉 `Global<Context>`
   持有的引用,再 `isolate->Dispose()`。顺序反过来(先 Dispose
   Isolate)是错的,会导致 `Global` 析构时访问已经销毁的 Isolate。

---

## 第三部分:和 QML/QV4 的详细对比

### 3.1 两边的真实代码并排放

**QML 侧**——Oak 项目自己的真实代码,一个字没改
（`qml-app/src/oakclient.h:21-43`)：

```cpp
class OakClient : public QObject {
  Q_OBJECT
  Q_PROPERTY(QString baseUrl READ baseUrl WRITE setBaseUrl NOTIFY baseUrlChanged)

public:
  Q_INVOKABLE void fetchInstances();
  Q_INVOKABLE void fetchManifest(const QString &instanceId);
  Q_INVOKABLE void fetchState(const QString &instanceId);
  Q_INVOKABLE void invokeAction(const QString &instanceId,
                                 const QString &actionId,
                                 const QVariantMap &params);
  Q_INVOKABLE void fetchCameras();
  Q_INVOKABLE void fetchBindings();
  // ...
};
```

`.qml` 里直接就能用,零胶水代码:

```qml
Button {
    text: "刷新实例列表"
    onClicked: OakClient.fetchInstances()
}
Label {
    text: OakClient.baseUrl
}
```

**V8 侧**——本项目 `tcpListen` 从声明到能在 JS 里用的完整链路:

```cpp
// 第一步：写一个符合 V8 FunctionCallback 签名的函数
void TcpListen(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  auto* state = static_cast<HostState*>(isolate->GetData(0));
  int port = args[0]->Int32Value(isolate->GetCurrentContext()).FromMaybe(0);
  if (args.Length() >= 2 && args[1]->IsFunction()) {
    state->on_connection.Reset(isolate, args[1].As<v8::Function>());
  }
  uv_tcp_init(state->loop, &state->tcp_server);
  // ...
}

// 第二步：在建 Context 之前，手动一行一行挂到 global 上
global->Set(isolate, "tcpListen", v8::FunctionTemplate::New(isolate, TcpListen));
```

```js
tcpListen(9123, (id) => print("connected: " + id));
```

### 3.2 表面像,底层机制完全不同

| | QML / QV4 | V8(本项目) |
|---|---|---|
| 暴露单位 | 一整个 C++ 类(`Q_OBJECT`) | 一个一个的 C++ 函数 |
| 谁生成绑定代码 | `moc`(编译期工具,自动生成) | 你自己手写(`FunctionTemplate::New`) |
| 何时决定暴露什么 | 写 C++ 类的时候(标注宏) | 建 `ObjectTemplate`/`global->Set(...)` 的时候 |
| 底层调用方式 | 元对象系统(运行时反射查表) | 直接函数指针调用 |
| 能否按 Context 差异化暴露 | 不自然(一个类注册后基本处处可见) | 天然支持(每个 Context 自己的 `global` 模板) |
| 典型使用场景 | UI 数据绑定(希望"能用的都自动能用") | 沙箱/受限执行环境(希望"精确到函数级别控制") |

### 3.3 为什么 Oak 和本项目都选"笨办法"

Oak 的 `runtime/loader.js` 给每个 driver 建一个新的 `vm.Context`,
`sandbox` 里只放 `module/exports/require/console/fetch/WebSocket/
Buffer/URLSearchParams` 这八样,一个都不多。如果 Oak 改用类似 QML
反射那种"整个类自动全暴露"的思路,细粒度控制"这个 driver 到底能碰到
什么"就做不到了——反射机制天然是"批量、粗粒度"的,不是不能做精细
控制,而是要做精细控制反而要绕回手动挑选这条路,等于又绕回了 V8
这种手动注册的模式。

**QML 从设计目标上就不是拿来隔离不信任代码的**——它假设 C++ 那一侧
（你的应用逻辑)是完全信任的,QML/JS 那一侧是"你自己写的 UI 逻辑",
两边没有安全边界的需求,所以能放心用反射自动暴露、图开发省事。
V8 嵌入到 Oak 这种"要跑不知道谁写的 driver 代码"的场景里,安全边界
必须精确到每个函数,手动注册的"啰嗦"，恰恰是它的价值所在。

---

## 第四部分:后续新增的四块代码

第二部分逐段读的 `main.cc` 是这个项目早期的版本——只有一个全局
`tcp_server`、没有子进程、没有 WebSocket/MQTT。项目后来又长了四块
东西,而且每一块都在真实调试中挖出过一个真 bug,值得单独讲清楚,
因为它们比前面的 `setTimeout`/TCP 例子更能体现"写嵌入式 V8 代码时,
容易在哪里出错"。

### 4.1 从"一个全局 server"到 `ListenServer`:多服务器重构

第二部分 2.5 节读到的 `TcpListen`/`OnNewConnection` 用的是
`state->tcp_server`、`state->on_connection` 这种**单一全局变量**。
这在只有一个 TCP server 的时候没问题,但项目一旦想同时跑
HTTP server(`http.js`)和 WebSocket server(`modules/websocket.js`)
——两者都是 `net.createServer(...).listen(port)`——问题就暴露了:
第二个 `.listen()` 调用会**直接覆盖**第一个 server 的
`on_connection`/`on_data`/`on_close`,因为它们全局只有一份。

这不是理论推演,是用真实的 `curl` 测出来的:先起 HTTP server,再起
WebSocket server,回头再 `curl` 第一个 HTTP server,直接没有任何响应
——第一个 server 的回调已经被第二个 server 的 `listen()` 悄悄换掉了。

修复方式是把"一个 server 该有的状态"从 `HostState` 里搬进一个新结构体:

```cpp
struct ListenServer {
  uv_tcp_t handle;
  int id;
  v8::Global<v8::Function> on_connection;
  v8::Global<v8::Function> on_data;
  v8::Global<v8::Function> on_close;
};

struct ClientConn {
  uv_tcp_t handle;
  int id;
  ListenServer* server;   // 新增:这个连接是哪个 server 接受的
};
```

`HostState` 相应地从"一个 server" 变成"一张 server 表":

```cpp
std::map<int, ListenServer*> servers;
int next_server_id = 1;
```

`_tcpListen` 现在返回一个 **server id**(不只是"注册监听"这一件事了),
`_onTcpData`/`_onTcpClose` 也多了一个"这是给哪个 server 注册回调"的
第一参数。`net.js` 里能看到 JS 侧怎么用这个 id(`net.js:47-77`):

```js
server.listen = function (port) {
  const serverId = _tcpListen(port, (id) => { ... });
  _onTcpData(serverId, (id, bytes) => { ... });
  _onTcpClose(serverId, (id) => { ... });
  return server;
};
```

`ClientConn` 里新增的 `server` 指针是关键——`OnRead`/`CloseClient`
不再往一个全局的 `state->on_data` 发消息,而是 `client->server->on_data`,
这样两个 server 的数据流才不会互相串。**这条经验和 2.5 节讲的
"为什么 `WriteRequest` 必须 `new` 在堆上"是同一类问题的另一种表现**:
只要一份状态可能同时被"多个逻辑上独立的东西"共用,就必须让每个
使用者拿到自己独立的一份,而不是共享一个全局槽位。

### 4.2 TCP 字节化:字符串为什么会腐蚀二进制数据

第二部分的 `OnRead`/`TcpWrite` 示例代码(旧版本)直接把收到的字节
`v8::String::NewFromUtf8` 成了字符串。这在 `print`/简单的 echo
server 上没问题,但 WebSocket 帧的长度字段、掩码 key,以及 MQTT 的
"Remaining Length" 变长整数,都是**任意字节值**,不保证是合法 UTF-8
——一旦被当字符串解码再重新编码,字节就变了。

修好之后,`OnRead` 不再造字符串,而是造一个真正的 `Uint8Array`:

```cpp
v8::Local<v8::ArrayBuffer> array_buffer = v8::ArrayBuffer::New(isolate, nread);
std::memcpy(array_buffer->GetBackingStore()->Data(), buf->base, nread);
v8::Local<v8::Uint8Array> data_array = v8::Uint8Array::New(array_buffer, 0, nread);
```

`net.js` 把这个原始 `Uint8Array` 包成真正的 `Buffer`
(`Buffer.from(bytes)`,`net.js:69`),而不是直接暴露给用户代码。
写方向同理:`toBytes()`(`net.js:27-29`)在**唯一一个位置**做
字符串→字节的转换,这样上层代码(`http.js` 拼 header、WebSocket 拼
握手响应)可以继续写 `socket.write("some string")`,而处理二进制帧
的代码(`websocket.js`/`mqtt.js`)则完全不调用任何字符串方法,
直接操作字节。

这条 bug 还牵连出另一个真实故障:`http.js` 原本拿**解码后字符串的
`.length`** 去跟 HTTP 头里的 `Content-Length`(一个**字节数**)比较
——用一个包含中文的 `curl -d` 请求体测试时直接卡死,因为字符串长度
（按 UTF-16 code unit 数)和字节长度对不上,永远等不到"应该已经收满"
的那一刻。两个 bug 根子相同(字符串长度 ≠ 字节长度),一次性一起修。

### 4.3 `child_process`:真正的子进程,两个真实 bug

`child_process.js` + `main.cc` 的 `ChildProcess`/`Spawn` 用 libuv 的
`uv_spawn` 起一个真正的 OS 子进程,`stdin`/`stdout`/`stderr` 各是一个
`uv_pipe_t`。这一块是目前项目里 libuv API 用得最"重"的一块,也踩出了
两个都靠真实跑起来的进程才发现的 bug。

**Bug 1:管道方向搞反。** libuv 的 `UV_READABLE_PIPE`/
`UV_WRITABLE_PIPE` 描述的是**子进程自己视角下**这根管道的方向,不是
父进程(我们)的视角。第一版代码是按"我们"的视角写的——我们要往
stdin **写**,所以标成 `WRITABLE`;我们要从 stdout **读**,所以标成
`READABLE`——这正好反了:

```cpp
// main.cc:1123-1142,注释里记录了这次真实调试
uv_stdio_container_t stdio[3];
stdio[0].flags = static_cast<uv_stdio_flags>(UV_CREATE_PIPE | UV_READABLE_PIPE);  // 子进程读它自己的 stdin
stdio[0].data.stream = reinterpret_cast<uv_stream_t*>(&child->stdin_pipe);
stdio[1].flags = static_cast<uv_stdio_flags>(UV_CREATE_PIPE | UV_WRITABLE_PIPE);  // 子进程写它自己的 stdout
stdio[1].data.stream = reinterpret_cast<uv_stream_t*>(&child->stdout_pipe);
stdio[2].flags = static_cast<uv_stdio_flags>(UV_CREATE_PIPE | UV_WRITABLE_PIPE);  // 子进程写它自己的 stderr
stdio[2].data.stream = reinterpret_cast<uv_stream_t*>(&child->stderr_pipe);
```

写反的那一版没有在 `uv_spawn` 这一步报错——管道本身建得"看起来"
完全正常,直到后面对 stdout 调用 `uv_read_start` 才当场失败,报
`ENOTCONN`("socket is not connected")。是先加了临时的
`fprintf(stderr, "[DEBUG] ...")` 在 `Spawn`/`OnChildExit`/管道回调
里,定位到具体是哪一步失败之后,才确认是方向反了,而不是靠猜。

**Bug 2:`exit` 事件和管道读取之间的竞态。** 第一版代码是
`uv_spawn` 的 `exit_cb`(子进程真正退出时触发)一fire,就立刻通知 JS
并关掉三个管道。但一个短命的子进程(比如 `echo hello`)完全可能
**先退出、libuv 才有空去读它写到 stdout 管道里的数据**——用真实的
`echo` 测试,现象就是:`exit` 事件的退出码是对的(`0`),但
`stdout` 的 `'data'` 事件**完全没有触发过**,输出就这么丢了。

修复思路是把"进程退出"和"两个管道各自读到 EOF"当成**三个独立、
时间点不确定谁先谁后**的信号,只有三个都发生了才真正告诉 JS:

```cpp
// main.cc:1006-1033
void MaybeFinishChild(ChildProcess* child, v8::Isolate* isolate) {
  if (!child->process_exited || !child->stdout_eof || !child->stderr_eof) return;
  // ... 三个条件都满足,才真正 CallJS(..., child->on_exit, ...)
  //     并 uv_close 四个 handle(process + 三个 pipe)
}
```

`OnChildExit`(进程退出)和 `OnChildPipeData` 的 `nread < 0` 分支
（某个管道读到 EOF)都只是把自己那一个 flag 置位,然后调用同一个
`MaybeFinishChild` 去检查"是不是三个都齐了"——这是**同一个事件等待
多个独立异步完成信号**的标准写法,`Promise.all` 在 JS 里做的是同一件
事,只是这里没有 `Promise` 可用,得自己拿几个 `bool` 手动攒。

`OnChildPipeData` 还有个小的 C++ 技巧值得一提——`stdout`/`stderr`
两条管道除了"往哪个字段写 EOF 标记""调用哪个回调"之外,处理逻辑
完全一样,所以用**成员指针**(`v8::Global<v8::Function> ChildProcess::*`)
把"该往哪个字段写"当参数传进去,一份实现服务两条管道
（`main.cc:1044-1079`),没有复制粘贴两份几乎相同的函数。

### 4.4 WebSocket(RFC 6455):握手是一次性 HTTP,帧是纯字节

`modules/websocket.js` 分两个阶段,和真实浏览器发起 WebSocket 连接
的过程完全对应:

**阶段一:握手**,本质上就是一次普通 HTTP 请求/响应,只是响应码是
`101` 而不是 `200`。核心是算出 `Sec-WebSocket-Accept`:

```js
// modules/websocket.js:96-99
function computeAcceptKey(clientKey) {
  const digestBytes = _cryptoSha1Bytes(_utf8ToBytes(clientKey + WS_MAGIC_GUID));
  return base64Encode(digestBytes);
}
```

`WS_MAGIC_GUID`(`258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)是 RFC 6455
里写死的一个常量,不是密钥——它存在的唯一目的是让服务器"证明"自己
真的理解 WebSocket 协议(客户端可以验证服务器不是随便哪个不懂协议
的 HTTP server 蒙对了响应)。`_cryptoSha1Bytes` 是专门为这里新增的
一个原生函数——项目已有的 `crypto.js`(内置模块)只暴露了 SHA-256、
而且返回十六进制字符串,这里需要 SHA-1 的**原始字节**去 base64,
所以直接调原生函数,没有为了这一处用途去改 `crypto.js` 的公开接口。

`base64Encode` 是手写的(`modules/websocket.js:67-86`)——项目的沙箱
里没有 `btoa()`(它是浏览器/Web API,不是 ECMAScript 语言本身自带的,
这也是为什么 `eval()` 能直接用而 `btoa()` 不能:前者是语言规范,后者
是平台另外加的)。

**阶段二:帧解析**,纯字节操作,和字符串完全无关:

```js
// modules/websocket.js:107-142(节选)
function tryParseFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  // len === 126 / 127 时,长度字段扩展成 2 字节 / 8 字节(省略)
  ...
  if (buf.length < offset + len) return null; // payload 还没收全
  let payload = buf.slice(offset, offset + len);
  if (masked) {
    const unmasked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i % 4];
    payload = unmasked;
  }
  return { opcode, payload, rest: buf.slice(offset + len) };
}
```

三个细节值得注意:

1. **`return null` 而不是抛错**——TCP 是流,一次 `'data'` 回调里的
   `chunk` 完全可能只包含半个帧(长度字段都没收全)。`tryParseFrame`
   遇到数据不够就直接说"还不知道",调用方(`createServer` 里的
   `while ((frame = tryParseFrame(pending)))` 循环)下次有新数据再重试
   ——这和 `http.js`、`mqtt.js` 判断"body 是否收全"用的是同一个思路。
2. **客户端→服务器的帧必须掩码,服务器→客户端的帧不掩码**——这是
   RFC 6455 写死的规则(防止某些恶意页面精心构造字节序列去污染
   共享代理缓存),`tryParseFrame` 解掩码、`encodeFrame` 从不加掩码,
   两个函数的不对称完全是照抄协议本身的不对称。
3. **`masked`/`maskKey`/`len` 全部是从原始字节位运算出来的**——如果
   这里收到的 `buf` 是之前版本那种 UTF-8 解码过的字符串,`buf[0]`
   这种按索引取字节的写法就完全对不上了,这正是 4.2 节字节化重构
   为什么是 WebSocket 能实现的**前提条件**,不是顺便做的。

### 4.5 MQTT 3.1.1:一个不需要任何新原生绑定的协议

`modules/mqtt.js` 是四个新增模块里最"便宜"的一个——**零新增 C++**。
原因很直接:MQTT 的报文格式就是"一个字节的包类型 + 一个变长整数
表示剩余长度 + 若干 2 字节长度前缀的字符串/原始字节",全部能用项目
已有的 `net`(字节)+ `buffer`(`Buffer.alloc`/`slice`/`set`)+
`_utf8ToBytes`/`_bytesToUtf8` 搭出来,协议本身不需要任何加密握手
（这点和 WebSocket 的 SHA-1 步骤正好相反)。

**"Remaining Length" 变长整数编码**,是这个模块里最值得读的一段
（`modules/mqtt.js:58-85`),思路和 UTF-8 多字节编码是同一类想法
（"最高位是延续标志,值分散在每个字节的低 7 位里"),但具体位布局是
MQTT 自己定义的,和 UTF-8 无关:

```js
function encodeRemainingLength(length) {
  const bytes = [];
  do {
    let byte = length % 128;
    length = Math.floor(length / 128);
    if (length > 0) byte |= 0x80;   // 还有后续字节,置最高位
    bytes.push(byte);
  } while (length > 0);
  return Buffer.from(bytes);
}
```

`topicMatches`(`modules/mqtt.js:210-221`)实现了真实的 `+`/`#`
通配符规则——`+` 匹配恰好一层,`#` 匹配这一层及之后所有层:

```js
function topicMatches(filter, topic) {
  const filterParts = filter.split("/");
  const topicParts = topic.split("/");
  for (let i = 0; i < filterParts.length; i++) {
    const part = filterParts[i];
    if (part === "#") return true;
    if (i >= topicParts.length) return false;
    if (part === "+") continue;
    if (part !== topicParts[i]) return false;
  }
  return filterParts.length === topicParts.length;
}
```

`createBroker()` 的路由逻辑(`modules/mqtt.js:223-269`)本身很短:
每个 socket 对应一个 `{ clientId, subscriptions }`,收到 `PUBLISH`
时遍历所有其他客户端,`topicMatches` 命中就转发。整个 broker 没有
维护任何"主题树"之类的索引结构——客户端数量和订阅数量都很小的场景
下,线性扫描足够了,这也是这个模块愿意承认的"偷懒"之一。

用来验证这个模块的,是一个手写的 Python 测试脚本(不是项目自带
代码,单独写的两个 socket 连接):一个订阅 `sensors/+/temperature`,
另一个往 `sensors/kitchen/temperature` 发一条带中文的 payload——
验证了通配符匹配和多字节 UTF-8 payload 都字节级别精确。

### 4.6 这四块新代码分别对应真实 Node 的什么

| 本项目新增 | 真实 Node |
|---|---|
| `ListenServer`(每个 server 独立状态) | Node 的 `net.Server` 内部本来就是每个实例自己的 C++ 句柄——本项目早期"一个全局 server"反而是偷懒之后才补的功课 |
| TCP 字节化(`Uint8Array`/`Buffer`) | Node 的 `net.Socket` 从来就是按字节工作的(`'data'` 事件默认给 `Buffer`,除非手动 `setEncoding`)——本项目一开始图简单直接给字符串,是反过来的弯路 |
| `child_process`(`uv_spawn` + 三条管道) | Node 的 `child_process.spawn()`,同样是 libuv 的 `uv_spawn` 在底层做的事——Node 自己的 C++ 层也要处理同样的 exit/pipe-EOF 时序问题 |
| `modules/websocket.js` | 真实的 `ws` npm 包——同样是纯 JS 实现,建在 Node 的 `net`/`crypto`/`Buffer` 之上,不是 Node 核心内置的一部分 |
| `modules/mqtt.js` | 真实的 `aedes`/`mosquitto` 之类的 MQTT broker 实现——同样不是任何语言运行时"自带"的东西,纯粹是协议解析 + 转发逻辑 |

---

## 参考

- V8 官方 embedding 指南（`v8gen.py`/`v8_hello_world` 样例源自
  这里)
- `README.md` —— 本项目的构建系统踩坑记录(GN vs CMake、libc++
  ABI 命名空间、macOS 部署版本冲突等)
- `~/oak/runtime/loader.js` —— Oak 真实的 `vm.Context` 沙箱实现
- `~/rtidriver/devtools/rti-mock/runtime.js` —— 本项目 TCP 部分
  "Handle + 全局回调"这套 API 风格的直接参考来源
- `~/oak/qml-app/src/oakclient.h` —— 本文档 QML 对比部分引用的
  真实代码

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

---

## 第二部分:main.cc 逐段精读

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

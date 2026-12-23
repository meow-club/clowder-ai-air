// Included once, after the private tab and host declarations.
extern int clowderEBAllowed(uintptr_t, const char *);
extern void clowderEBResult(uint64_t, const char *, const char *);

static void clowderEBConsole(WKWebViewConfiguration *cfg) {
    NSString *source = @"(()=>{const entries=window.__clowderLogs=[];"
        "function add(type,args){try{entries.push({type,text:args.map(String).join(' ').slice(0,4096)});"
        "if(entries.length>200)entries.shift()}catch{}}"
        "for(const k of ['log','info','debug','warn','error']){const orig=console[k];"
        "console[k]=function(...args){add(k,args);return orig.apply(console,args)}}"
        "addEventListener('error',e=>add('error',[e.message]));"
        "addEventListener('unhandledrejection',e=>add('error',[e.reason]))})()";
    WKUserScript *script = [[WKUserScript alloc] initWithSource:source injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES];
    [cfg.userContentController addUserScript:script];
    [script release];
}

static void clowderEBClearDialog(ClowderEBTab *tab) {
    if (!tab.answer) return;
    void (^answer)(BOOL, NSString *) = [tab.answer copy];
    tab.answer = nil;
    NSWindow *sheet = tab.sheet.window;
    if (sheet.sheetParent) [sheet.sheetParent endSheet:sheet];
    tab.sheet = nil;
    answer(NO, nil);
    [answer release];
}

// traverse is YES only for back/forward history traversal, where moving between
// fragment entries is a same-document jump. Address-bar navigation always
// loads the destination, including when the current URL carries a fragment.
static void clowderEBCheckLoad(ClowderEBHost *host, ClowderEBTab *tab, WKNavigation *nav, NSURL *dest, NSString *cur, BOOL traverse) {
    NSString *old = [cur componentsSeparatedByString:@"#"].firstObject;
    NSString *next = [dest.absoluteString componentsSeparatedByString:@"#"].firstObject;
    if (!nav || ([old isEqualToString:next] && (dest.fragment != nil || (traverse && [cur containsString:@"#"])))) {
        tab.pendingURL = nil;
        clowderEBEmitTabEvent(host,tab,"cancelled",nil,1,0,nil,nil);
    }
}

void clowderEBShow(void *ptr, const char *key, const char *json) {
    clowderEBRunOnMainSync(^{
        ClowderEBHost *host = ptr;
        if (!host || host->closed || !key || !json) return;
        ClowderEBTab *tab = host->tabs[[NSString stringWithUTF8String:key]];
        if (!tab.answer || tab.sheet) return;
        NSDictionary *info = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:json length:strlen(json)] options:0 error:nil];
        if (!tab.webView || tab.webView.isHidden || !host->nsWindow || !host->nsWindow.isVisible ||
            host->nsWindow.attachedSheet || ![info isKindOfClass:[NSDictionary class]]) {
            clowderEBClearDialog(tab);
            return;
        }
        NSAlert *alert = [[[NSAlert alloc] init] autorelease];
        tab.sheet = alert;
        alert.messageText = tab.webView.URL.host ?: @"Website";
        alert.informativeText = info[@"message"] ?: @"";
        [alert addButtonWithTitle:@"OK"];
        if (![info[@"type"] isEqual:@"alert"]) [alert addButtonWithTitle:@"Cancel"];
        NSTextField *field = nil;
        if ([info[@"type"] isEqual:@"prompt"]) {
            field = [[[NSTextField alloc] initWithFrame:NSMakeRect(0,0,300,24)] autorelease];
            field.stringValue = info[@"initial"] ?: @"";
            alert.accessoryView = field;
        }
        [alert beginSheetModalForWindow:host->nsWindow completionHandler:^(NSModalResponse response){
            if (tab.sheet != alert || !tab.answer) return;
            void (^answer)(BOOL, NSString *) = [tab.answer copy];
            tab.answer = nil;
            tab.sheet = nil;
            answer(response == NSAlertFirstButtonReturn, field.stringValue);
            [answer release];
        }];
    });
}

int clowderEBAnswer(void *ptr, const char *key, int accepted, const char *text) {
    __block int answered = 0;
    clowderEBRunOnMainSync(^{
        ClowderEBHost *host = ptr;
        if (!host || host->closed || !key) return;
        ClowderEBTab *tab = host->tabs[[NSString stringWithUTF8String:key]];
        if (!tab.answer || tab.sheet) return;
        void (^answer)(BOOL, NSString *) = [tab.answer copy];
        tab.answer = nil;
        answer(accepted != 0, text ? [NSString stringWithUTF8String:text] : @"");
        [answer release];
        answered = 1;
    });
    return answered;
}

void clowderEBRun(void *ptr, const char *key, const char *script, uint64_t ticket) {
    clowderEBRunOnMainSync(^{
        ClowderEBHost *host = ptr;
        ClowderEBTab *tab = host && !host->closed && key ? host->tabs[[NSString stringWithUTF8String:key]] : nil;
        if (!tab.webView || tab.disposed || !script) {
            clowderEBResult(ticket, NULL, "tab closed");
            return;
        }
        if (*script) {
            [tab.webView evaluateJavaScript:[NSString stringWithUTF8String:script] completionHandler:^(id result, NSError *error) {
                NSString *value = [result isKindOfClass:[NSString class]] ? result : nil;
                clowderEBResult(ticket, value.UTF8String, error ? error.localizedDescription.UTF8String : (value ? NULL : "missing script result"));
            }];
        } else {
            WKSnapshotConfiguration *config = [[[WKSnapshotConfiguration alloc] init] autorelease];
            if (@available(macOS 10.15, *)) config.afterScreenUpdates = !tab.webView.hidden;
            [tab.webView takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
                @autoreleasepool {
                    NSData *tiff = image.TIFFRepresentation;
                    NSBitmapImageRep *rep = tiff ? [NSBitmapImageRep imageRepWithData:tiff] : nil;
                    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                    NSString *value = [png base64EncodedStringWithOptions:0];
                    clowderEBResult(ticket, value.UTF8String, error ? error.localizedDescription.UTF8String : (value ? NULL : "snapshot failed"));
                }
            }];
        }
    });
}

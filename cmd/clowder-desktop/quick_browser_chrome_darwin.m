#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <dispatch/dispatch.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void clowderQBChromeCallback(uintptr_t handleID, char *action, char *url, char *title);

@interface ClowderQBChromeHandler : NSObject <WKScriptMessageHandler>
@property (nonatomic, assign) uintptr_t handleID;
@property (nonatomic, assign) NSWindow *nsWindow;
@property (nonatomic, assign) WKWebView *pageWebView;
@end

@implementation ClowderQBChromeHandler

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.body isKindOfClass:[NSDictionary class]]) {
        return;
    }
    NSDictionary *dict = (NSDictionary *)message.body;
    NSString *action = [dict[@"action"] isKindOfClass:[NSString class]] ? dict[@"action"] : @"";
    if (action.length == 0) {
        return;
    }

    if ([action isEqualToString:@"drag"]) {
        if (self.nsWindow != nil && NSApp != nil) {
            NSEvent *ev = [NSApp currentEvent];
            if (ev != nil) {
                [self.nsWindow performWindowDragWithEvent:ev];
            }
        }
        return;
    }
    if ([action isEqualToString:@"dblclick"]) {
        if (self.nsWindow != nil) {
            [self.nsWindow performZoom:nil];
        }
        return;
    }
    if ([action isEqualToString:@"back"]) {
        if (self.pageWebView != nil && [self.pageWebView canGoBack]) {
            [self.pageWebView goBack];
        }
        return;
    }
    if ([action isEqualToString:@"forward"]) {
        if (self.pageWebView != nil && [self.pageWebView canGoForward]) {
            [self.pageWebView goForward];
        }
        return;
    }
    if ([action isEqualToString:@"reload"]) {
        if (self.pageWebView != nil) {
            [self.pageWebView reload];
        }
        return;
    }
    if ([action isEqualToString:@"copy"]) {
        NSString *u = self.pageWebView.URL.absoluteString;
        if (u != nil && u.length > 0 && ![u isEqualToString:@"about:blank"]) {
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            [pb clearContents];
            [pb setString:u forType:NSPasteboardTypeString];
        }
        return;
    }

    NSString *urlStr = [dict[@"url"] isKindOfClass:[NSString class]] ? dict[@"url"] : @"";
    if (urlStr.length == 0 && self.pageWebView != nil && self.pageWebView.URL != nil) {
        NSString *cur = self.pageWebView.URL.absoluteString;
        if (cur != nil && ![cur isEqualToString:@"about:blank"]) {
            urlStr = cur;
        }
    }
    NSString *titleStr = [dict[@"title"] isKindOfClass:[NSString class]] ? dict[@"title"] : @"";
    if (titleStr.length == 0 && self.pageWebView != nil && self.pageWebView.title != nil) {
        titleStr = self.pageWebView.title;
    }
    clowderQBChromeCallback(self.handleID, (char *)[action UTF8String], (char *)[urlStr UTF8String], (char *)[titleStr UTF8String]);
}

@end

typedef struct {
    NSWindow *nsWindow;
    WKWebView *pageWebView;
    WKWebView *chromeWebView;
    ClowderQBChromeHandler *handler;
    double railHeight;
} ClowderQBChromeHost;

static void clowderRunOnMainSync(void (^block)(void)) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

void *clowderQBChromeAttach(void *nsWindowPtr, double railHeight, const char *chromeHTML, uintptr_t handleID) {
    if (nsWindowPtr == NULL || chromeHTML == NULL || railHeight <= 0) {
        return NULL;
    }
    NSString *htmlStr = [NSString stringWithUTF8String:chromeHTML];
    if (htmlStr == nil) {
        return NULL;
    }

    __block ClowderQBChromeHost *host = NULL;
    clowderRunOnMainSync(^{
        @autoreleasepool {
            NSWindow *nsWindow = (__bridge NSWindow *)nsWindowPtr;
            NSView *contentView = [nsWindow contentView];
            if (contentView == nil) {
                return;
            }
            WKWebView *pageWebView = nil;
            for (NSView *sub in [contentView subviews]) {
                if ([sub isKindOfClass:[WKWebView class]]) {
                    pageWebView = (WKWebView *)sub;
                    break;
                }
            }
            if (pageWebView == nil) {
                return;
            }

            NSRect bounds = [contentView bounds];
            CGFloat pageH = bounds.size.height - railHeight;
            if (pageH < 100) {
                pageH = 100;
            }

            // Place the webpage WKWebView strictly below the 38px top chrome rail
            // so the webpage scrollbar lives inside the webpage box and never cuts
            // across the outer Clowder titlebar.
            [pageWebView setFrame:NSMakeRect(0, 0, bounds.size.width, pageH)];
            [pageWebView setAutoresizingMask:NSViewWidthSizable | NSViewHeightSizable];
            pageWebView.allowsBackForwardNavigationGestures = YES;

            ClowderQBChromeHandler *handler = [[ClowderQBChromeHandler alloc] init];
            handler.handleID = handleID;
            handler.nsWindow = nsWindow;
            handler.pageWebView = pageWebView;

            WKUserContentController *ucc = [[WKUserContentController alloc] init];
            [ucc addScriptMessageHandler:handler name:@"clowderQBChrome"];

            WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
            cfg.userContentController = ucc;

            WKWebView *chromeWebView = [[WKWebView alloc]
                initWithFrame:NSMakeRect(0, bounds.size.height - railHeight, bounds.size.width, railHeight)
                configuration:cfg];
            [chromeWebView setAutoresizingMask:NSViewWidthSizable | NSViewMinYMargin];
            if ([chromeWebView respondsToSelector:@selector(setValue:forKey:)]) {
                @try {
                    [chromeWebView setValue:@NO forKey:@"drawsBackground"];
                } @catch (NSException *ignored) {}
            }
            [chromeWebView loadHTMLString:htmlStr baseURL:nil];
            [contentView addSubview:chromeWebView positioned:NSWindowAbove relativeTo:pageWebView];

            [cfg release];
            [ucc release];

            host = (ClowderQBChromeHost *)calloc(1, sizeof(ClowderQBChromeHost));
            host->nsWindow = nsWindow;
            host->pageWebView = pageWebView;
            host->chromeWebView = chromeWebView;
            host->handler = handler;
            host->railHeight = railHeight;
        }
    });
    return (void *)host;
}

void clowderQBChromeEval(void *hostPtr, const char *js) {
    if (hostPtr == NULL || js == NULL) {
        return;
    }
    char *copied = strdup(js);
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->chromeWebView != nil) {
                NSString *script = [NSString stringWithUTF8String:copied];
                if (script != nil) {
                    [host->chromeWebView evaluateJavaScript:script completionHandler:nil];
                }
            }
        }
        free(copied);
    });
}

void clowderQBChromeReadPageState(void *hostPtr, char **outURL, char **outTitle, int *outBack, int *outFwd) {
    *outURL = NULL;
    *outTitle = NULL;
    *outBack = 0;
    *outFwd = 0;
    if (hostPtr == NULL) {
        return;
    }
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->pageWebView == nil) {
                return;
            }
            NSString *u = host->pageWebView.URL.absoluteString;
            if (u != nil && ![u isEqualToString:@"about:blank"]) {
                *outURL = strdup([u UTF8String]);
            }
            NSString *t = host->pageWebView.title;
            if (t != nil) {
                *outTitle = strdup([t UTF8String]);
            }
            *outBack = [host->pageWebView canGoBack] ? 1 : 0;
            *outFwd = [host->pageWebView canGoForward] ? 1 : 0;
        }
    });
}

void clowderQBChromeNavAction(void *hostPtr, int kind) {
    if (hostPtr == NULL) {
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->pageWebView == nil) {
                return;
            }
            if (kind == 1 && [host->pageWebView canGoBack]) {
                [host->pageWebView goBack];
            } else if (kind == 2 && [host->pageWebView canGoForward]) {
                [host->pageWebView goForward];
            } else if (kind == 3) {
                [host->pageWebView reload];
            }
        }
    });
}

void clowderQBChromeFocusBar(void *hostPtr) {
    if (hostPtr == NULL) {
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->nsWindow != nil && host->chromeWebView != nil) {
                [host->nsWindow makeFirstResponder:host->chromeWebView];
                [host->chromeWebView evaluateJavaScript:@"window.__qbFocusUrl && window.__qbFocusUrl();" completionHandler:nil];
            }
        }
    });
}

void clowderQBChromeClose(void *hostPtr) {
    if (hostPtr == NULL) {
        return;
    }
    clowderRunOnMainSync(^{
        @autoreleasepool {
            ClowderQBChromeHost *host = (ClowderQBChromeHost *)hostPtr;
            if (host->chromeWebView != nil) {
                [host->chromeWebView.configuration.userContentController removeScriptMessageHandlerForName:@"clowderQBChrome"];
                [host->chromeWebView removeFromSuperview];
                [host->chromeWebView release];
                host->chromeWebView = nil;
            }
            if (host->handler != nil) {
                host->handler.nsWindow = nil;
                host->handler.pageWebView = nil;
                [host->handler release];
                host->handler = nil;
            }
            free(host);
        }
    });
}

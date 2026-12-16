export interface GreetingOptions {
    name: string;
    punctuation?: string;
}

export function greet(options: GreetingOptions): string {
    const punctuation = options.punctuation ?? '!';
    return 'Hello, ' + options.name + punctuation;
}

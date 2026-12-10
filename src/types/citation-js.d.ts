// citation-js ships no type declarations. Only what the build scripts use is declared here.
declare module "citation-js" {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type Any = any;

    class Cite implements Iterable<Any> {
        static parse: {input: {chain: (input: string) => Any}};

        data: Any[];

        constructor(data?: Any, options?: Any);

        set(data: Any, options?: Any): this;

        format(format: string, options?: Any): string;

        get(options?: Any): string;

        [Symbol.iterator](): Iterator<Any>;
    }

    export default Cite;
}
